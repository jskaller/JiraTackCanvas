import api, { route } from '@forge/api';
import { errorResult } from '../../lib/errors.js';
import { DESCRIPTION_LIMITS } from '../../lib/issueDescription.js';
import { isLicensedUser } from '../../lib/license.js';
import { loadJiraTackIssue } from '../../lib/issueContext.js';
import { mergeDescription, splitDescription } from '../../lib/descriptionBlocks.js';
import { rateLimitedResult, responseHeader } from '../../lib/rateLimit.js';
import { recordWriteSpend } from '../../lib/spendLedger.js';

const MAX_SUMMARY = 215;
const SUMMARY_PREFIX = '[JiraTack]';

function hasField(input, name) {
  return Object.prototype.hasOwnProperty.call(input, name);
}

export async function updateIssue(payload, claims) {
  const issueKey = payload && payload.issueKey;
  const input = (payload && payload.fields) || {};

  if (typeof issueKey !== 'string' || issueKey.length === 0) {
    return errorResult('BAD_REQUEST', 'issueKey is required.');
  }

  const supported = ['statusId', 'priorityId', 'assigneeAccountId', 'summary', 'descriptionText'];
  if (!supported.some((name) => hasField(input, name))) {
    return errorResult('BAD_REQUEST', 'No supported fields were provided.');
  }

  if (hasField(input, 'statusId') && (typeof input.statusId !== 'string' || input.statusId.length === 0)) {
    return errorResult('BAD_REQUEST', 'statusId must be a non-empty string.');
  }
  if (hasField(input, 'summary') && typeof input.summary !== 'string') {
    return errorResult('BAD_REQUEST', 'summary must be a string.');
  }
  if (hasField(input, 'descriptionText') && typeof input.descriptionText !== 'string') {
    return errorResult('BAD_REQUEST', 'descriptionText must be a string.');
  }
  // The update path writes the body through the same ADF builder, so it gets
  // the same ceiling as create (M-3, D100).
  if (hasField(input, 'descriptionText') && input.descriptionText.length > DESCRIPTION_LIMITS.bodyChars) {
    return errorResult(
      'VALIDATION_ERROR',
      `descriptionText must be ${DESCRIPTION_LIMITS.bodyChars} characters or fewer.`,
    );
  }

  const context = await loadJiraTackIssue(issueKey, claims || {});
  if (!context.ok) {
    console.error('[JiraTack] updateIssue rejected by context:', issueKey, context.error && context.error.error && context.error.error.code);
    return context.error;
  }

  console.log('[JiraTack] updateIssue:', issueKey, Object.keys(input));

  const updateFields = {};

  if (hasField(input, 'priorityId')) {
    updateFields.priority = input.priorityId ? { id: String(input.priorityId) } : null;
  }

  if (hasField(input, 'assigneeAccountId')) {
    const accountId = input.assigneeAccountId ? String(input.assigneeAccountId) : null;
    if (accountId && claims && claims.scope === 'guest_create' && !(await isLicensedUser(accountId))) {
      return errorResult(
        'VALIDATION_ERROR',
        'Guest tickets must be assigned to a licensed JiraTack user.',
      );
    }
    updateFields.assignee = accountId ? { accountId } : null;
  }

  if (hasField(input, 'summary')) {
    const raw = input.summary.trim();
    if (raw.length === 0) {
      return errorResult('VALIDATION_ERROR', 'Summary cannot be empty.');
    }
    if (raw.length > MAX_SUMMARY) {
      return errorResult('VALIDATION_ERROR', `Summary must be ${MAX_SUMMARY} characters or fewer.`);
    }
    updateFields.summary = raw.startsWith(SUMMARY_PREFIX) ? raw : `${SUMMARY_PREFIX} ${raw}`;
  }

  if (hasField(input, 'descriptionText')) {
    const split = splitDescription(context.fields.description);
    if (!split.header) {
      return errorResult(
        'VALIDATION_ERROR',
        'This description is missing the JiraTack header. Edit it in Jira instead.',
      );
    }
    updateFields.description = mergeDescription(input.descriptionText, split);
  }

  if (Object.keys(updateFields).length > 0) {
    const headers = { 'Content-Type': 'application/json' };
    const body = JSON.stringify({ fields: updateFields });

    let res = await api.asApp().requestJira(
      route`/rest/api/3/issue/${issueKey}?overrideScreenSecurity=true&overrideEditableFlag=true`,
      { method: 'PUT', headers, body },
    );

    let detail = '';
    if (!res.ok) {
      try {
        detail = await res.text();
      } catch (e) {
        detail = '';
      }
    }

    // Team-managed projects reject the override flags; retry a plain update.
    if (!res.ok && (res.status === 400 || res.status === 403)) {
      console.error('[JiraTack] updateIssue override failed, retrying plain:', issueKey, res.status, detail.slice(0, 300));
      res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`, {
        method: 'PUT',
        headers,
        body,
      });
      detail = '';
      if (!res.ok) {
        try {
          detail = await res.text();
        } catch (e) {
          detail = '';
        }
      }
    }

    if (!res.ok) {
      console.error('[JiraTack] updateIssue failed:', issueKey, Object.keys(updateFields), res.status, detail);
      if (res.status === 400) {
        return errorResult('VALIDATION_ERROR', 'Jira rejected the issue update.', { raw: detail.slice(0, 500) });
      }
      if (Number(res.status) === 429) {
        return rateLimitedResult(res.status, () => responseHeader(res, 'Retry-After'), 'issue update');
      }
      return errorResult('INTERNAL', `Jira issue update failed with HTTP ${res.status}.`, { raw: detail.slice(0, 500) });
    }
    console.log('[JiraTack] updateIssue applied:', issueKey, Object.keys(updateFields), res.status);
    try {
      await recordWriteSpend(claims && claims.aud, 1);
    } catch (e) {
      // ignore — telemetry must not fail the update
    }
  }

  if (input.statusId) {
    // Field updates run first. If this second write fails, the changes above
    // are already in Jira; report that instead of a clean-looking failure.
    const appliedFields = Object.keys(updateFields);
    const withPartial = (result) => (appliedFields.length === 0 ? result : {
      ok: false,
      error: {
        ...result.error,
        message: `${result.error.message} The other changes were already applied.`,
        details: {
          ...(result.error.details || {}),
          partialUpdate: { appliedFields, failed: 'statusId' },
        },
      },
    });

    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/transitions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transition: { id: input.statusId } }),
    });
    if (!res.ok) {
      let detail = '';
      try {
        detail = await res.text();
      } catch (e) {
        detail = '';
      }
      console.error('[JiraTack] transition failed:', issueKey, input.statusId, res.status, detail.slice(0, 400));
      if (res.status === 400) {
        return withPartial(errorResult('VALIDATION_ERROR', 'Jira rejected the transition.'));
      }
      if (Number(res.status) === 429) {
        return withPartial(rateLimitedResult(res.status, () => responseHeader(res, 'Retry-After'), 'status transition'));
      }
      return withPartial(errorResult('INTERNAL', `Jira transition failed with HTTP ${res.status}.`));
    }
    console.log('[JiraTack] transition ok:', issueKey, input.statusId);
    try {
      await recordWriteSpend(claims && claims.aud, 1);
    } catch (e) {
      // ignore — telemetry must not fail the update
    }
  }

  return {
    ok: true,
    data: { configVersion: context.config.configVersion || '' },
  };
}
