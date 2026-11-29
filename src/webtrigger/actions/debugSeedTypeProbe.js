import api, { route } from '@forge/api';
import { getInstallationConfig } from '../../lib/config.js';
import { requireAdminClaims } from '../../lib/access.js';

/**
 * TEMPORARY live diagnostic (remove after the post-5.191 seed-type question
 * closes). Read-only: reports the install config relevant to seed creation
 * and the live create-metadata for a project, plus what the fixed selection
 * logic would pick from it.
 */
export async function debugSeedTypeProbe(payload, claims) {
  const denied = requireAdminClaims(claims, 'Only Jira admins can inspect seed config.');
  if (denied) return denied;

  const rawKey = typeof payload.projectKey === 'string' ? payload.projectKey.trim().toUpperCase() : '';
  if (!rawKey) {
    return { ok: false, error: { code: 'BAD_REQUEST', message: 'projectKey is required.' } };
  }

  const config = await getInstallationConfig();
  const projectConfig = (config.projects && config.projects[rawKey]) || null;

  const res = await api.asApp().requestJira(route`/rest/api/3/issue/createmeta/${rawKey}/issuetypes`);
  if (!res.ok) {
    return { ok: true, data: { projectKey: rawKey, createmetaStatus: res.status, projectConfig } };
  }
  const data = await res.json();
  const list = (data && data.issueTypes) || (data && data.values) || [];
  const types = list.map((t) => ({ id: t && t.id != null ? String(t.id) : null, name: t && t.name, subtask: Boolean(t && t.subtask) }));
  const picked = types.find((t) => t.name === 'Task' && !t.subtask)
    || types.find((t) => !t.subtask && t.name !== 'Epic')
    || types.find((t) => !t.subtask)
    || types[0];

  return {
    ok: true,
    data: {
      projectKey: rawKey,
      canvasTicketProject: config.canvasTicketProject || '',
      projectConfigDefaultIssueTypeId: projectConfig ? (projectConfig.defaultIssueTypeId || null) : null,
      createmetaStatus: res.status,
      typeCount: types.length,
      types,
      picked,
    },
  };
}
