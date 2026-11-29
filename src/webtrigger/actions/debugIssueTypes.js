import api, { route } from '@forge/api';
import { requireAdminClaims } from '../../lib/access.js';

/**
 * TEMPORARY live diagnostic (remove after the KAN-120 type question closes).
 * Reads issue type, labels, project and description shape for given keys.
 */
export async function debugIssueTypes(payload, claims) {
  const denied = requireAdminClaims(claims, 'Only Jira admins can inspect issues.');
  if (denied) return denied;

  const keys = Array.isArray(payload.issueKeys) ? payload.issueKeys.filter((k) => typeof k === 'string') : [];
  if (keys.length === 0 || keys.length > 10) {
    return { ok: false, error: { code: 'BAD_REQUEST', message: 'Provide 1-10 issueKeys.' } };
  }

  const issues = [];
  for (const key of keys) {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}?fields=issuetype,labels,project,description,attachment`);
    if (!res.ok) {
      issues.push({ key, status: res.status });
      continue;
    }
    const data = await res.json();
    const fields = (data && data.fields) || {};
    const description = fields.description;
    issues.push({
      key,
      issueType: fields.issuetype ? { id: fields.issuetype.id, name: fields.issuetype.name } : null,
      labels: Array.isArray(fields.labels) ? fields.labels : null,
      project: fields.project ? fields.project.key : null,
      descriptionNodes: description && Array.isArray(description.content)
        ? description.content.map((n) => ({ type: n && n.type, layout: n && n.attrs && n.attrs.layout, media: Array.isArray(n && n.content) ? n.content.map((c) => ({ type: c && c.type, id: c && c.attrs && c.attrs.id, mediaType: c && c.attrs && c.attrs.type })) : null }))
        : null,
      attachments: Array.isArray(fields.attachment) ? fields.attachment.map((a) => ({ id: a && a.id, filename: a && a.filename })) : null,
    });
  }
  return { ok: true, data: { issues } };
}
