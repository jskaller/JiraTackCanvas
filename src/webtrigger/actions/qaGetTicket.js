import api, { route } from '@forge/api';
import { errorResult } from '../../lib/errors.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { normalizeUrl } from '../../shared/urlNormalize.js';
import { adfToText } from '../../shared/adfText.js';
import { isTicketKey, listTickets } from '../../lib/qaTickets.js';

/**
 * Read one QA ticket's actual Jira fields for the View Ticket overlay.
 *
 * The ticket must be one of this page's recorded tickets, so the action cannot
 * be used to read arbitrary issues with the app's permissions. The body is
 * rendered as plain text from ADF; the overlay never injects Jira HTML.
 */

const MAX_SUMMARY = 250;
const MAX_NAME = 120;
const MAX_DESCRIPTION = 20000;

function validate(payload, claims) {
  if (!claims || typeof claims.sub !== 'string' || claims.sub.length === 0) {
    return { error: errorResult('TOKEN_INVALID', 'A reviewer identity is required.') };
  }
  if (claims.scope === 'guest_create') {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'Guests do not have QA tools.') };
  }
  if (claims.qaAvailable !== true) {
    return { error: errorResult('UPGRADE_REQUIRED', 'The QA pack is not enabled for this installation.') };
  }

  const canvasId = typeof (payload && payload.canvasId) === 'string' ? payload.canvasId.trim() : '';
  if (!canvasId) return { error: errorResult('BAD_REQUEST', 'canvasId is required.') };
  if (!canAccessCanvas(claims, canvasId)) {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'This canvas is not available to you.') };
  }

  const pageUrl = normalizeUrl(typeof (payload && payload.pageUrl) === 'string' ? payload.pageUrl : '');
  if (!pageUrl) return { error: errorResult('BAD_REQUEST', 'pageUrl is required.') };

  const ticketKey = typeof (payload && payload.ticketKey) === 'string'
    ? payload.ticketKey.trim().toUpperCase()
    : '';
  if (!isTicketKey(ticketKey)) {
    return { error: errorResult('BAD_REQUEST', 'ticketKey must be a Jira issue key.') };
  }

  return { canvasId, pageUrl, ticketKey };
}

function nameOf(value, limit = MAX_NAME) {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value);
  return text.trim().slice(0, limit);
}

function personName(user) {
  if (!user || typeof user !== 'object') return '';
  return nameOf(user.displayName || user.accountId || '');
}

function descriptionTextOf(description) {
  if (typeof description === 'string') return description.slice(0, MAX_DESCRIPTION);
  if (!description || typeof description !== 'object') return '';
  try {
    return adfToText(description).slice(0, MAX_DESCRIPTION);
  } catch (e) {
    return '';
  }
}

export async function qaGetTicket(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId: request.canvasId }));
  if (!canvas) return errorResult('NOT_FOUND', 'That canvas does not exist.');

  const tickets = await listTickets(canvas.key, request.pageUrl);
  if (!tickets.some((ticket) => ticket.key === request.ticketKey)) {
    return errorResult('NOT_FOUND', 'That ticket is not part of this page\'s QA work.');
  }

  let res;
  try {
    res = await api.asApp().requestJira(
      route`/rest/api/3/issue/${request.ticketKey}?fields=summary,status,priority,issuetype,assignee,reporter,project,labels,parent,description,updated`,
    );
  } catch (e) {
    console.error('[JiraTack] qaGetTicket read failed:', e && e.message ? e.message : e);
    return errorResult('INTERNAL', 'The ticket could not be read from Jira.');
  }
  if (!res.ok) {
    if (res.status === 404) return errorResult('NOT_FOUND', 'That ticket no longer exists in Jira.');
    return errorResult('INTERNAL', `Reading the ticket failed with HTTP ${res.status}.`);
  }

  let issue;
  try {
    issue = await res.json();
  } catch (e) {
    return errorResult('INTERNAL', 'Jira returned an unreadable ticket.');
  }
  const fields = (issue && issue.fields) || {};
  const status = fields.status || {};
  const statusCategory = status.statusCategory || {};
  const project = fields.project || {};
  const parent = fields.parent || {};

  return {
    ok: true,
    data: {
      ticket: {
        key: request.ticketKey,
        summary: nameOf(fields.summary, MAX_SUMMARY),
        status: {
          name: nameOf(status.name || statusCategory.name || '', 60),
          category: nameOf(statusCategory.key || statusCategory.name || '', 40),
        },
        priority: nameOf(fields.priority && fields.priority.name, 60),
        issueType: nameOf(fields.issuetype && fields.issuetype.name, 60),
        assignee: personName(fields.assignee),
        reporter: personName(fields.reporter),
        project: {
          key: nameOf(project.key, 40),
          name: nameOf(project.name, 120),
        },
        labels: (Array.isArray(fields.labels) ? fields.labels : [])
          .map((label) => nameOf(label, 60))
          .filter(Boolean)
          .slice(0, 20),
        parentKey: nameOf(parent.key, 40),
        updated: typeof fields.updated === 'string' ? fields.updated : null,
        descriptionText: descriptionTextOf(fields.description),
      },
    },
  };
}
