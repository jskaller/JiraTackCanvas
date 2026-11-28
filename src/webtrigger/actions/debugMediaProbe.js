import api, { route } from '@forge/api';
import { requireAdminClaims } from '../../lib/access.js';

/**
 * TEMPORARY live diagnostic (remove after the KAN-120 media question closes).
 * Tries description PUT variants against one issue and restores the original
 * description, reporting per-variant HTTP status and Jira error text.
 */
export async function debugMediaProbe(payload, claims) {
  const denied = requireAdminClaims(claims, 'Only Jira admins can probe media references.');
  if (denied) return denied;

  const issueKey = typeof payload.issueKey === 'string' ? payload.issueKey : '';
  if (!issueKey) {
    return { ok: false, error: { code: 'BAD_REQUEST', message: 'issueKey is required.' } };
  }

  const getRes = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}?fields=description,attachment`);
  if (!getRes.ok) {
    return { ok: false, error: { code: 'INTERNAL', message: `Baseline read failed with HTTP ${getRes.status}.` } };
  }
  const current = await getRes.json();
  const original = (current && current.fields && current.fields.description) || null;
  const attachments = (current && current.fields && Array.isArray(current.fields.attachment))
    ? current.fields.attachment.map((a) => ({ id: a && a.id, filename: a && a.filename, mimeType: a && a.mimeType, size: a && a.size }))
    : [];

  async function putVariant(name, description) {
    const put = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { description } }),
    });
    let text = '';
    try { text = await put.text(); } catch (e) { text = ''; }
    return { name, status: put.status, body: text.slice(0, 300) };
  }

  const base = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'media probe' }] }] };
  const pin = attachments.find((a) => a && a.filename === 'jiratack-pin.png');
  const pinId = pin ? String(pin.id) : '10127';
  const results = [];

  results.push(await putVariant('plain-paragraph', base));
  results.push(await putVariant('mediaSingle-file-empty-collection', {
    ...base,
    content: [...base.content, {
      type: 'mediaSingle', attrs: { layout: 'center' },
      content: [{ type: 'media', attrs: { id: pinId, type: 'file', collection: '' } }],
    }],
  }));
  results.push(await putVariant('mediaSingle-image-empty-collection', {
    ...base,
    content: [...base.content, {
      type: 'mediaSingle', attrs: { layout: 'center' },
      content: [{ type: 'media', attrs: { id: pinId, type: 'image', collection: '' } }],
    }],
  }));
  results.push(await putVariant('paragraph-mediaInline-file', {
    ...base,
    content: [...base.content, {
      type: 'paragraph',
      content: [{ type: 'mediaInline', attrs: { id: pinId, type: 'file', collection: '' } }],
    }],
  }));

  let restored = null;
  if (original) {
    const restore = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { description: original } }),
    });
    restored = restore.status;
  }

  return { ok: true, data: { attachments, results, restored } };
}
