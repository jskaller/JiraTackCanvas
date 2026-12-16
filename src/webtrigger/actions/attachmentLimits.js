import api, { route } from '@forge/api';
import { errorResult } from '../../lib/errors.js';
import { MAX_UPLOAD_BYTES } from '../../shared/attachmentLimits.js';

/**
 * "Let Jira decide" (plan 6.2): the client must not guess a size limit. Jira
 * publishes one per site, and an admin may have raised it, so we ask.
 */
export async function attachmentLimits() {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/attachment/meta`);
    if (!res.ok) {
      return errorResult('INTERNAL', `Could not read attachment limits (HTTP ${res.status}).`);
    }
    const data = await res.json();
    // The client enforces what this returns; Jira's limit can be larger than
    // both our product limit and the chunked path, so the smallest of the three
    // is the truth.
    const jiraLimit = Number(data && data.uploadLimit) || 0;
    return {
      ok: true,
      data: {
        enabled: data && data.enabled === true,
        // A missing/zero Jira limit still has to carry our own ceiling, or the
        // form would skip its size check entirely (RC-5).
        uploadLimit: jiraLimit > 0 ? Math.min(jiraLimit, MAX_UPLOAD_BYTES) : MAX_UPLOAD_BYTES,
      },
    };
  } catch (e) {
    return errorResult('INTERNAL', 'Could not read attachment limits.');
  }
}
