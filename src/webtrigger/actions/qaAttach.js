import { errorResult } from '../../lib/errors.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { isTicketKey, listTickets } from '../../lib/qaTickets.js';
import { readScreenshotUpload, deleteScreenshotUpload } from './screenshotUpload.js';
import { attachScreenshot } from './attachments.js';
import { validateCommon } from './qaWizardPayload.js';

/**
 * Attach a previously uploaded file to an already-created QA ticket (D125).
 *
 * The wizard submits the ticket first and uploads attachments afterwards, so a
 * slow or failed file can never hold the ticket hostage. Only a ticket recorded
 * for this canvas+page can receive the upload — the same guard `qaGetTicket`
 * uses.
 */

export async function qaAttach(payload, claims) {
  const request = validateCommon(payload, claims, { needTool: false });
  if (request.error) return request.error;

  const ticketKey = typeof (payload && payload.ticketKey) === 'string'
    ? payload.ticketKey.trim().toUpperCase()
    : '';
  if (!isTicketKey(ticketKey)) {
    return errorResult('BAD_REQUEST', 'ticketKey must be a Jira issue key.');
  }
  const uploadId = typeof (payload && payload.uploadId) === 'string'
    ? payload.uploadId.trim()
    : '';
  if (!/^[a-f0-9]{32}$/.test(uploadId)) {
    return errorResult('BAD_REQUEST', 'uploadId is invalid.');
  }

  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId: request.canvasId }));
  if (!canvas) return errorResult('NOT_FOUND', 'That canvas does not exist.');

  const tickets = await listTickets(canvas.key, request.pageUrl);
  if (!tickets.some((ticket) => ticket.key === ticketKey)) {
    return errorResult('NOT_FOUND', 'That ticket is not part of this page\'s QA work.');
  }

  const upload = await readScreenshotUpload(uploadId, claims);
  if (!upload.ok) {
    return errorResult('VALIDATION_ERROR', 'The attachment upload is missing or expired. Try uploading it again.');
  }
  try {
    await attachScreenshot(ticketKey, upload.dataUrl, upload.filename);
  } catch (e) {
    console.error('[JiraTack] qaAttach failed:', e && e.message ? e.message : e);
    return errorResult('INTERNAL', 'The attachment could not be attached to the ticket.');
  } finally {
    try {
      await deleteScreenshotUpload(uploadId, upload.chunkCount);
    } catch (e) {
      // TTL cleans up; deleting is best-effort.
    }
  }

  return {
    ok: true,
    data: {
      ticketKey,
      attached: true,
      filename: upload.filename || '',
    },
  };
}
