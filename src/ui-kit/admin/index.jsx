import React, { useState, useEffect } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Checkbox,
  DynamicTable,
  Heading,
  Inline,
  Lozenge,
  SectionMessage,
  Stack,
  Text,
  Textfield,
} from '@forge/react';
import { invoke, router } from '@forge/bridge';

const DEFAULT_CONFIG = {
  viewPermissionMode: 'per_user_projects',
  canvasTicketProject: '',
  qaPackEnabled: false,
  qaAllowedUsers: [],
};

const STATUS_APPEARANCE = {
  active: 'success',
  inactive: 'default',
  expired: 'warning',
  revoked: 'removed',
};

function formatWhen(value) {
  if (!value) return 'never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'unknown';
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

const HEAD = {
  cells: [
    { key: 'guest', content: 'Guest', width: 26 },
    { key: 'sponsor', content: 'Sponsor', width: 18 },
    { key: 'status', content: 'Status', width: 10 },
    { key: 'link', content: 'Link expires', width: 14 },
    { key: 'usage', content: 'Pairings · pins', width: 14 },
    { key: 'actions', content: 'Actions', width: 18 },
  ],
};

const AdminApp = () => {
  const [config, setConfig] = useState(DEFAULT_CONFIG);
  const [error, setError] = useState(null);
  const [invites, setInvites] = useState([]);
  const [invitesError, setInvitesError] = useState(null);
  const [busyRef, setBusyRef] = useState(null);
  const [confirmRef, setConfirmRef] = useState(null);
  const [confirmGuestRef, setConfirmGuestRef] = useState(null);
  const [showRevokedFor, setShowRevokedFor] = useState({});
  const [textFields, setTextFields] = useState(null);
  const [fieldCatalogueError, setFieldCatalogueError] = useState(null);
  const [fieldsSaved, setFieldsSaved] = useState(false);
  const [storeUrls, setStoreUrls] = useState({ chromeStoreUrl: '', firefoxXpiUrl: '' });
  const [storeSaved, setStoreSaved] = useState(false);
  const [ticketProject, setTicketProject] = useState('');
  const [ticketProjectSaved, setTicketProjectSaved] = useState(false);
  const [qaQuery, setQaQuery] = useState('');
  const [qaResults, setQaResults] = useState([]);
  const [qaSearchError, setQaSearchError] = useState(null);
  const [qaAccessError, setQaAccessError] = useState(null);
  const [qaBusy, setQaBusy] = useState(false);

  const loadInvites = async () => {
    try {
      const res = await invoke('listGuestInvites', {});
      if (res && res.ok && res.data) {
        setInvites(res.data.invites || []);
        setInvitesError(null);
      } else {
        setInvitesError((res && res.error && res.error.message) || 'Could not load invitations.');
      }
    } catch (e) {
      setInvitesError(e && e.message ? e.message : 'Could not load invitations.');
    }
  };

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const res = await invoke('getInstallationConfig', {});
        if (mounted && res && res.ok && res.data) {
          setConfig({ ...DEFAULT_CONFIG, ...res.data });
          setTicketProject(res.data.canvasTicketProject || '');
          setStoreUrls({
            chromeStoreUrl: res.data.chromeStoreUrl || '',
            firefoxXpiUrl: res.data.firefoxXpiUrl || '',
          });
        }
      } catch (e) {
        if (mounted) setError(e && e.message ? e.message : 'Unknown error');
      }
      try {
        const res = await invoke('listTextFields', {});
        if (mounted) {
          if (res && res.ok && res.data) setTextFields(res.data.fields || []);
          else {
            setTextFields([]);
            setFieldCatalogueError((res && res.error && res.error.message) || 'Text fields could not be loaded.');
          }
        }
      } catch (e) {
        if (mounted) {
          setTextFields([]);
          setFieldCatalogueError(e && e.message ? e.message : 'Text fields could not be loaded.');
        }
      }
      if (mounted) await loadInvites();
    })();
    return () => { mounted = false; };
  }, []);

  const setMode = async (mode) => {
    setError(null);
    try {
      const res = await invoke('setInstallationConfig', { viewPermissionMode: mode });
      if (res && res.ok && res.data) {
        setConfig({ ...DEFAULT_CONFIG, ...res.data });
      }
    } catch (err) {
      setError(err && err.message ? err.message : 'Unknown error');
    }
  };

  // D51/D144: the installation switch gates QA tools for a site, and only the
  // Jira admins' explicit allowlist decides who on the site may use them.
  const setQaPack = async (enabled) => {
    setError(null);
    try {
      const res = await invoke('setInstallationConfig', { qaPackEnabled: enabled === true });
      if (res && res.ok && res.data) {
        setConfig({ ...DEFAULT_CONFIG, ...res.data });
      }
    } catch (err) {
      setError(err && err.message ? err.message : 'Unknown error');
    }
  };

  const allowedQaUsers = Array.isArray(config.qaAllowedUsers) ? config.qaAllowedUsers : [];

  const saveQaAllowedUsers = async (nextUsers) => {
    setQaAccessError(null);
    setQaBusy(true);
    try {
      const res = await invoke('setInstallationConfig', { qaAllowedUsers: nextUsers });
      if (res && res.ok && res.data) {
        setConfig({ ...DEFAULT_CONFIG, ...res.data });
      } else {
        setQaAccessError((res && res.error && res.error.message) || 'Could not save QA access.');
      }
    } catch (err) {
      setQaAccessError(err && err.message ? err.message : 'Could not save QA access.');
    } finally {
      setQaBusy(false);
    }
  };

  const addQaUser = (user) => {
    if (!user || !user.accountId || allowedQaUsers.some((entry) => entry.accountId === user.accountId)) return;
    return saveQaAllowedUsers([...allowedQaUsers, {
      accountId: user.accountId,
      displayName: user.displayName || '',
    }]);
  };

  const removeQaUser = (accountId) => (
    saveQaAllowedUsers(allowedQaUsers.filter((entry) => entry.accountId !== accountId))
  );

  const searchForQaUsers = async () => {
    const query = qaQuery.trim();
    if (!query) return;
    setQaSearchError(null);
    setQaBusy(true);
    try {
      const res = await invoke('searchQaUsers', { query });
      if (res && res.ok && res.data) {
        setQaResults(Array.isArray(res.data.users) ? res.data.users : []);
      } else {
        setQaResults([]);
        setQaSearchError((res && res.error && res.error.message) || 'Could not search Jira users.');
      }
    } catch (err) {
      setQaResults([]);
      setQaSearchError(err && err.message ? err.message : 'Could not search Jira users.');
    } finally {
      setQaBusy(false);
    }
  };

  const selectedFieldIds = Array.isArray(config.textFields) ? config.textFields.map((field) => field.id) : [];

  const saveTextFields = async (nextIds) => {
    setFieldCatalogueError(null);
    setFieldsSaved(false);
    const catalogue = new Map((textFields || []).map((field) => [field.id, field.name]));
    const textFieldsPayload = nextIds
      .filter((id) => catalogue.has(id))
      .map((id) => ({ id, name: catalogue.get(id) }));
    setConfig((current) => ({ ...current, textFields: textFieldsPayload }));
    try {
      const res = await invoke('setInstallationConfig', { textFields: textFieldsPayload });
      if (res && res.ok && res.data) {
        setConfig({ ...DEFAULT_CONFIG, ...res.data });
        setFieldsSaved(true);
      } else {
        setFieldCatalogueError((res && res.error && res.error.message) || 'Could not save fields.');
      }
    } catch (e) {
      setFieldCatalogueError(e && e.message ? e.message : 'Could not save fields.');
    }
  };

  const toggleTextField = (fieldId, checked) => {
    const next = new Set(selectedFieldIds);
    if (checked) next.add(fieldId);
    else next.delete(fieldId);
    saveTextFields(Array.from(next));
  };

  const saveTicketProject = async () => {
    setTicketProjectSaved(false);
    setError(null);
    try {
      const res = await invoke('setInstallationConfig', { canvasTicketProject: ticketProject });
      if (res && res.ok && res.data) {
        setConfig({ ...DEFAULT_CONFIG, ...res.data });
        setTicketProject(res.data.canvasTicketProject || '');
        setTicketProjectSaved(true);
      } else {
        setError((res && res.error && res.error.message) || 'Could not save the canvas ticket project.');
      }
    } catch (e) {
      setError(e && e.message ? e.message : 'Could not save the canvas ticket project.');
    }
  };

  const saveStoreUrls = async () => {
    setStoreSaved(false);
    try {
      const res = await invoke('setInstallationConfig', { ...storeUrls });
      if (res && res.ok && res.data) {
        setStoreSaved(true);
      } else {
        setError((res && res.error && res.error.message) || 'Could not save the extension links.');
      }
    } catch (e) {
      setError(e && e.message ? e.message : 'Could not save the extension links.');
    }
  };

  const act = async (ref, action, payload) => {
    setBusyRef(ref);
    setInvitesError(null);
    try {
      const res = await invoke(action, { tokenRef: ref, ...(payload || {}) });
      if (!res || !res.ok) {
        throw new Error((res && res.error && res.error.message) || 'Action failed.');
      }
      await loadInvites();
      // Regeneration can succeed while the old invite fails to revoke; show
      // that warning without treating the new link as an error.
      if (res.data && res.data.warning) setInvitesError(res.data.warning);
    } catch (err) {
      setInvitesError(err && err.message ? err.message : 'Action failed.');
    } finally {
      setBusyRef(null);
      setConfirmRef(null);
      setConfirmGuestRef(null);
    }
  };

  const mode = (config && config.viewPermissionMode) || 'per_user_projects';

  // One card per person (D48): invites are grouped by reviewer email, which is
  // what the reviewer binding is derived from. Active first, then soonest expiry.
  const guestGroups = (() => {
    const byEmail = new Map();
    invites.forEach((invite) => {
      const key = invite.guestEmail || invite.tokenRef;
      if (!byEmail.has(key)) {
        byEmail.set(key, {
          key,
          name: invite.guestName || 'Guest',
          email: invite.guestEmail || '',
          invites: [],
        });
      }
      byEmail.get(key).invites.push(invite);
    });

    const groups = [...byEmail.values()].map((group) => {
      const active = group.invites
        .filter((invite) => invite.status !== 'revoked')
        .sort((a, b) => (a.linkExpiresAt || 0) - (b.linkExpiresAt || 0));
      const revoked = group.invites
        .filter((invite) => invite.status === 'revoked')
        .sort((a, b) => (b.linkExpiresAt || 0) - (a.linkExpiresAt || 0));
      const sponsor = active[0] || group.invites[0] || {};
      // The pin count lives on the reviewer binding, so it is one number for the
      // person, not one per invite.
      const pins = Math.max(0, ...group.invites.map((invite) => Number(invite.pinCount) || 0));
      return {
        ...group,
        active,
        revoked,
        pins,
        sponsor: sponsor.issuedByName || sponsor.issuedBy || 'unknown',
      };
    });

    groups.sort((a, b) => {
      const aLive = a.active.length > 0;
      const bLive = b.active.length > 0;
      if (aLive !== bLive) return aLive ? -1 : 1;
      const aNext = a.active[0] ? a.active[0].linkExpiresAt || 0 : 0;
      const bNext = b.active[0] ? b.active[0].linkExpiresAt || 0 : 0;
      return aNext - bNext;
    });

    return groups;
  })();

  const inviteRow = (invite) => (
    <Stack key={invite.tokenRef} space="space.050">
      <Inline space="space.100" alignBlock="center">
        <Lozenge appearance={STATUS_APPEARANCE[invite.status] || 'default'}>{invite.status}</Lozenge>
        <Text>{(invite.canvases || []).join(', ') || 'No canvases'}</Text>
        <Text>expires {formatWhen(invite.linkExpiresAt)}</Text>
        <Text>{invite.pairings} of {invite.pairingsLimit} devices</Text>
      </Inline>
      {actionsFor(invite, false)}
    </Stack>
  );

  const actionsFor = (invite) => {
    const busy = busyRef === invite.tokenRef;
    const buttons = [];
    if (invite.status === 'active') {
      buttons.push(
        <Button key="toggle" appearance="subtle" isDisabled={busy} onClick={() => act(invite.tokenRef, 'setGuestInviteActive', { active: false })}>
          Deactivate
        </Button>,
      );
    }
    if (invite.status === 'inactive') {
      buttons.push(
        <Button key="toggle" appearance="subtle" isDisabled={busy} onClick={() => act(invite.tokenRef, 'setGuestInviteActive', { active: true })}>
          Activate
        </Button>,
      );
    }
    if (invite.status !== 'revoked') {
      buttons.push(
        <Button key="relink" appearance="subtle" isDisabled={busy} onClick={() => act(invite.tokenRef, 'regenerateGuestInvite')}>
          New link
        </Button>,
      );
    }
    if (invite.installerUrl) {
      buttons.push(
        <Button
          key="open"
          appearance="subtle"
          onClick={async () => {
            try {
              await router.open(invite.installerUrl);
            } catch (e) {
              setInvitesError(e && e.message ? e.message : 'Could not open the installer link.');
            }
          }}
        >
          Open link
        </Button>,
      );
    }
    if (invite.status !== 'revoked') {
      buttons.push(
        <Button
          key="revoke"
          appearance="subtle"
          isDisabled={busy}
          onClick={() => {
            if (confirmRef === invite.tokenRef) {
              act(invite.tokenRef, 'revokeGuestInvite');
            } else {
              setConfirmRef(invite.tokenRef);
            }
          }}
        >
          {confirmRef === invite.tokenRef ? 'Confirm revoke' : 'Revoke'}
        </Button>,
      );
    }
    return <Inline space="space.050">{buttons}</Inline>;
  };

  const rowsFor = (list) => list.map((invite) => ({
    key: invite.tokenRef,
    cells: [
      {
        key: 'guest',
        content: (
          <Stack space="space.025">
            <Text>{invite.guestName}</Text>
            <Text>{invite.guestEmail}</Text>
          </Stack>
        ),
      },
      { key: 'sponsor', content: <Text>{invite.issuedByName || invite.issuedBy || 'unknown'}</Text> },
      {
        key: 'status',
        content: <Lozenge appearance={STATUS_APPEARANCE[invite.status] || 'default'}>{invite.status}</Lozenge>,
      },
      { key: 'link', content: <Text>{formatWhen(invite.linkExpiresAt)}</Text> },
      {
        key: 'usage',
        content: <Text>{invite.pairings} of {invite.pairingsLimit} · {invite.pinCount} pins</Text>,
      },
      { key: 'actions', content: actionsFor(invite) },
    ],
  }));

  return (
    <Stack space="space.400">
      <Heading level="h2">JiraTack admin</Heading>

      {error && (
        <SectionMessage appearance="error" title="Configuration error">
          <Text>{error}</Text>
        </SectionMessage>
      )}

      <Stack space="space.100">
        <Heading level="h4">Access model</Heading>
        <Text>
          Guests see the projects their sponsor can browse, restricted to the canvases you selected when
          issuing the link.
        </Text>
        <Inline space="space.100">
          <Button
            appearance={mode === 'per_user_projects' ? 'primary' : 'default'}
            onClick={() => setMode('per_user_projects')}
          >
            Per-user projects
          </Button>
          <Button
            appearance={mode === 'open' ? 'primary' : 'default'}
            onClick={() => setMode('open')}
          >
            Open
          </Button>
        </Inline>
      </Stack>

      <Stack space="space.100">
        <Heading level="h4">QA pack</Heading>
        <Text>
          Makes the QA tools available only to the people you add below. Each person can still
          choose whether to show the panel in their own browser, and guests never receive QA tools.
          Sold as a site edition, never per user.
        </Text>
        <Checkbox
          label={config.qaPackEnabled ? 'QA pack is enabled for this site' : 'QA pack is disabled'}
          isChecked={config.qaPackEnabled === true}
          onChange={() => setQaPack(config.qaPackEnabled !== true)}
        />
        <Text>People with QA access</Text>
        {allowedQaUsers.length === 0 ? (
          <Text>No one has QA access yet.</Text>
        ) : (
          <Stack space="space.050">
            {allowedQaUsers.map((user) => (
              <Inline key={user.accountId} space="space.100" alignBlock="center">
                <Text>{user.displayName ? `${user.displayName} (${user.accountId})` : user.accountId}</Text>
                <Button
                  appearance="subtle"
                  isDisabled={qaBusy}
                  onClick={() => removeQaUser(user.accountId)}
                >
                  Remove
                </Button>
              </Inline>
            ))}
          </Stack>
        )}
        <Inline space="space.100" alignBlock="end">
          <Textfield
            label="Add Jira user"
            value={qaQuery}
            placeholder="Search name or email"
            onChange={(value) => setQaQuery(value && value.target ? value.target.value : value)}
          />
          <Button isDisabled={qaBusy || !qaQuery.trim()} onClick={searchForQaUsers}>
            Search
          </Button>
        </Inline>
        {qaSearchError && <SectionMessage appearance="error" title="User search">{qaSearchError}</SectionMessage>}
        {qaResults.length > 0 && (
          <Stack space="space.050">
            {qaResults.map((user) => {
              const already = allowedQaUsers.some((entry) => entry.accountId === user.accountId);
              return (
                <Inline key={user.accountId} space="space.100" alignBlock="center">
                  <Text>{user.displayName ? `${user.displayName} (${user.accountId})` : user.accountId}</Text>
                  <Button
                    appearance={already ? 'default' : 'primary'}
                    isDisabled={already || qaBusy}
                    onClick={() => addQaUser(user)}
                  >
                    {already ? 'Added' : 'Add'}
                  </Button>
                </Inline>
              );
            })}
          </Stack>
        )}
        {qaAccessError && <SectionMessage appearance="error" title="QA access">{qaAccessError}</SectionMessage>}
      </Stack>

      <Stack space="space.100">
        <Heading level="h4">Browser extension links</Heading>
        <Text>
          Where the dashboard and guest invite pages send people to install the extension. Leave a
          field empty until that listing exists.
        </Text>
        <Textfield
          label="Chrome Web Store URL"
          value={storeUrls.chromeStoreUrl}
          onChange={(value) => setStoreUrls({ ...storeUrls, chromeStoreUrl: value && value.target ? value.target.value : value })}
        />
        <Textfield
          label="Firefox add-on (.xpi) URL"
          value={storeUrls.firefoxXpiUrl}
          onChange={(value) => setStoreUrls({ ...storeUrls, firefoxXpiUrl: value && value.target ? value.target.value : value })}
        />
        <Inline space="space.100">
          <Button onClick={saveStoreUrls}>Save links</Button>
          {storeSaved && <Text>Saved.</Text>}
        </Inline>
      </Stack>

      <Stack space="space.100">
        <Heading level="h4">Canvas tickets</Heading>
        <Text>
          One Jira project hosts the canvas index ticket and one ticket per canvas, with the page
          captures attached. Saving checks Jira's create metadata and creates or verifies the
          branded index ticket; existing canvas tickets stay in the old project if you change this.
        </Text>
        <Textfield
          label="Jira project key"
          value={ticketProject}
          onChange={(value) => setTicketProject(value && value.target ? value.target.value : value)}
        />
        <Inline space="space.100">
          <Button onClick={saveTicketProject}>Save project</Button>
          {ticketProjectSaved && <Text>{ticketProject ? 'Project and index ticket saved.' : 'Project setting cleared.'}</Text>}
        </Inline>
      </Stack>

      <Stack space="space.100">
        <Heading level="h4">Available text fields</Heading>
        <Text>
          Fields a canvas can pre-fill on new tickets, across the whole installation. Only text
          and URL fields are listed. A canvas picks from this list; values are written when the
          field is on the Create screen for the ticket's type, otherwise they go into the
          description.
        </Text>
        {fieldCatalogueError && (
          <SectionMessage appearance="error" title="Text fields">
            <Text>{fieldCatalogueError}</Text>
          </SectionMessage>
        )}
        {textFields === null && <Text>Loading fields…</Text>}
        {textFields && textFields.length === 0 && (
          <Text>No text fields are available. Custom fields of type Text or URL appear here.</Text>
        )}
        {textFields && textFields.length > 0 && (
          <Stack space="space.100">
            {textFields.map((field) => (
              <Checkbox
                key={field.id}
                label={field.name}
                isChecked={selectedFieldIds.includes(field.id)}
                onChange={(e) => toggleTextField(field.id, !!(e && e.target ? e.target.checked : e))}
              />
            ))}
          </Stack>
        )}
        {fieldsSaved && <Text>Saved.</Text>}
      </Stack>

      <Stack space="space.100">
        <Heading level="h4">Guest invitations</Heading>
        <Text>One reviewer, one card. Deactivating pauses an invite; revoking it is permanent. Use Revoke all invites to end every invite for that person. To give an existing guest more or different canvases, invite them again with the same name and email and send the new guest code; they click the settings icon in the JiraTack sidebar and enter it under Guest code & access.</Text>

        {invitesError && (
          <SectionMessage appearance="error" title="Invitations">
            <Text>{invitesError}</Text>
          </SectionMessage>
        )}

        {guestGroups.length === 0 ? (
          <Text>No guest invitations issued.</Text>
        ) : (
          <Stack space="space.200">
            {guestGroups.map((group) => {
              const activeCount = group.active.length;
              const total = group.invites.length;
              const busy = busyRef ? group.invites.some((invite) => invite.tokenRef === busyRef) : false;
              const showRevoked = Boolean(showRevokedFor[group.key]);
              return (
                <Box
                  key={group.key}
                  padding="space.200"
                  xcss={{
                    borderWidth: 'border.width',
                    borderStyle: 'solid',
                    borderColor: 'color.border',
                    borderRadius: 'radius.medium',
                    backgroundColor: 'elevation.surface',
                  }}
                >
                  <Stack space="space.150">
                    <Inline space="space.100" alignBlock="center" spread="space-between">
                      <Inline space="space.100" alignBlock="center">
                        <Text weight="medium">{group.name}</Text>
                        <Text>{group.email}</Text>
                        <Lozenge appearance={activeCount > 0 ? 'success' : 'removed'}>
                          {activeCount > 0 ? `${activeCount} active` : 'none active'}
                        </Lozenge>
                        <Text>
                          {total} {total === 1 ? 'invite' : 'invites'}
                          {' · '}
                          {group.pins} {group.pins === 1 ? 'pin' : 'pins'}
                          {' · '}
                          {group.sponsor}
                        </Text>
                      </Inline>
                      {activeCount > 1 && (
                        <Button
                          appearance="subtle"
                          isDisabled={busy}
                          onClick={() => {
                            if (confirmGuestRef === group.key) {
                              act(group.active[0].tokenRef, 'revokeGuestInvites');
                            } else {
                              setConfirmGuestRef(group.key);
                            }
                          }}
                        >
                          {confirmGuestRef === group.key
                            ? `Confirm revoke all invites for ${group.name}`
                            : 'Revoke all invites'}
                        </Button>
                      )}
                    </Inline>

                    {group.active.length > 0 && (
                      <Stack space="space.100">
                        {group.active.map((invite) => inviteRow(invite))}
                      </Stack>
                    )}

                    {group.revoked.length > 0 && (
                      <Stack space="space.100">
                        <Inline>
                          <Button
                            appearance="subtle"
                            onClick={() => setShowRevokedFor((prev) => ({ ...prev, [group.key]: !prev[group.key] }))}
                          >
                            {showRevoked ? 'Hide' : 'Show'} {group.revoked.length} revoked {group.revoked.length === 1 ? 'invite' : 'invites'}
                          </Button>
                        </Inline>
                        {showRevoked && (
                          <Stack space="space.100">
                            {group.revoked.map((invite) => inviteRow(invite))}
                          </Stack>
                        )}
                      </Stack>
                    )}
                  </Stack>
                </Box>
              );
            })}
          </Stack>
        )}

      </Stack>
    </Stack>
  );
};

ForgeReconciler.render(<AdminApp />);
