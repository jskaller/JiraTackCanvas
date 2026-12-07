import React, { useEffect, useState } from 'react';
import {
  getCanvasConfig,
  setCanvasConfig,
  listAvailableTextFields,
  renameCanvas,
  assignCanvasFolder,
  clearCanvasPreview,
  setCanvasStyleGuide,
  getCanvasQaTerms,
  setCanvasQaTermsEnabled,
  setCanvasQaPacks,
  setCanvasQaLanguage,
  canvasTickets,
  buildBrowseUrl,
} from '../api';
import FieldPrefillEditor from './FieldPrefillEditor';
import { toSafeHttpUrl } from '@shared/safeUrl';
import { openExternal } from '../external';

/**
 * Canvas detail: Pages | Fields | Access (D42).
 *
 * The canvas key is the identity; the name is an editable label. Fields are the
 * per-canvas pre-fills, chosen from the installation catalogue.
 */
export default function CanvasDetail({ canvas, initialTab, folders, jiraBaseUrl, buildJqlUrl, qaAvailable, onBack, onRefresh, onOpenJira, onGuestLink }) {
  const [tab, setTab] = useState(initialTab === 'fields' ? 'fields' : 'pages');
  const [name, setName] = useState(canvas.canvasName);
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState(null);
  const [folderName, setFolderName] = useState(canvas.folder || '');
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState(null);
  const [previewNote, setPreviewNote] = useState(null);
  const [previewCaptured, setPreviewCaptured] = useState(null);
  const [previewReason, setPreviewReason] = useState(null);

  const [availableFields, setAvailableFields] = useState([]);
  const [fieldsLoading, setFieldsLoading] = useState(true);
  const [fieldsError, setFieldsError] = useState(null);
  const [rows, setRows] = useState([]);
  const [fieldsBusy, setFieldsBusy] = useState(false);
  const [fieldsSaved, setFieldsSaved] = useState(false);
  const [styleGuideId, setStyleGuideId] = useState('');
  const [styleGuides, setStyleGuides] = useState([]);
  const [styleBusy, setStyleBusy] = useState(false);
  const [styleError, setStyleError] = useState(null);

  const [terms, setTerms] = useState([]);
  const [termsEnabled, setTermsEnabled] = useState(true);
  const [termsBusy, setTermsBusy] = useState(false);
  const [termsError, setTermsError] = useState(null);
  const [termsNote, setTermsNote] = useState(null);
  const [packs, setPacks] = useState([]);
  const [language, setLanguageState] = useState('auto');
  const [languages, setLanguages] = useState([]);

  const [tickets, setTickets] = useState([]);
  const [ticketsBusy, setTicketsBusy] = useState(false);
  const [ticketsError, setTicketsError] = useState(null);
  const [ticketsTruncated, setTicketsTruncated] = useState(false);

  useEffect(() => {
    setName(canvas.canvasName);
    setFolderName(canvas.folder || '');
  }, [canvas.canvasName, canvas.folder]);

  // The Canvas tab reads its own state: pre-fills, the preview flag and the
  // field catalogue. Without this the tab sat on "Loading fields…" for ever and
  // the header called a stored preview "unknown".
  useEffect(() => {
    let alive = true;
    setFieldsLoading(true);
    setFieldsError(null);
    setPreviewCaptured(null);
    Promise.all([
      getCanvasConfig(canvas.canvasKey),
      listAvailableTextFields(),
    ])
      .then(([config, catalogue]) => {
        if (!alive) return;
        if (config && config.ok && config.data) {
          const stored = Array.isArray(config.data.prefillFields) ? config.data.prefillFields : [];
          setRows(stored.map((row, index) => ({
            key: `prefill-${index}-${row.fieldId || row.fieldName || ''}`,
            fieldId: row.fieldId || '',
            value: row.value || '',
          })));
          setPreviewCaptured(Boolean(config.data.thumbnailCaptured));
          setPreviewReason(config.data.thumbnailNote || null);
        } else {
          setFieldsError((config && config.error && config.error.message) || 'Canvas settings could not be loaded.');
        }
        if (catalogue && catalogue.ok && catalogue.data) {
          setAvailableFields(catalogue.data.fields || []);
        } else if (catalogue && catalogue.error) {
          setFieldsError((current) => current || catalogue.error.message || 'Fields could not be loaded.');
        }
      })
      .catch((e) => {
        if (alive) setFieldsError(e && e.message ? e.message : 'Canvas settings could not be loaded.');
      })
      .then(() => {
        if (alive) setFieldsLoading(false);
      });
    return () => { alive = false; };
  }, [canvas.canvasKey]);

  useEffect(() => {
    if (initialTab === 'fields') setTab('fields');
  }, [initialTab]);

  // QA surfaces are hidden for installations without the pack; a tab that was
  // open (or linked) falls back to Pages rather than showing a blank panel.
  useEffect(() => {
    if (!qaAvailable && tab === 'terms') setTab('pages');
  }, [qaAvailable, tab]);

  useEffect(() => {
    if (tab !== 'tickets') return undefined;
    let alive = true;
    setTicketsBusy(true);
    setTicketsError(null);
    canvasTickets(canvas.canvasKey, 100)
      .then((result) => {
        if (!alive) return;
        if (result && result.ok && result.data) {
          setTickets(result.data.tickets || []);
          setTicketsTruncated(result.data.truncated === true);
        } else {
          setTicketsError((result && result.error && result.error.message) || 'Tickets could not be loaded.');
        }
      })
      .catch((e) => {
        if (alive) setTicketsError(e && e.message ? e.message : 'Tickets could not be loaded.');
      })
      .then(() => {
        if (alive) setTicketsBusy(false);
      });
    return () => { alive = false; };
  }, [tab, canvas.canvasKey]);

  // Custom Terms are installation-wide; this canvas only owns the switch.
  useEffect(() => {
    if (tab !== 'terms') return undefined;
    let alive = true;
    setTermsBusy(true);
    setTermsError(null);
    getCanvasQaTerms(canvas.canvasKey)
      .then((result) => {
        if (!alive) return;
        if (result && result.ok && result.data) {
          setTerms(result.data.words || []);
          setTermsEnabled(result.data.enabled !== false);
          setPacks(result.data.packs || []);
          setLanguageState(result.data.language || 'auto');
          setLanguages(result.data.languages || []);
          setStyleGuideId(result.data.styleGuideId || '');
          setStyleGuides(result.data.styleGuides || []);
        } else {
          setTermsError((result && result.error && result.error.message) || 'Custom Terms could not be loaded.');
        }
      })
      .catch((e) => {
        if (alive) setTermsError(e && e.message ? e.message : 'Custom Terms could not be loaded.');
      })
      .then(() => {
        if (alive) setTermsBusy(false);
      });
    return () => { alive = false; };
  }, [tab, canvas.canvasKey]);

  function termError(result, fallback) {
    return (result && result.error && result.error.message) || fallback;
  }

  async function handleToggleTerms(event) {
    const next = event.target.checked;
    setTermsBusy(true);
    setTermsError(null);
    try {
      const result = await setCanvasQaTermsEnabled(canvas.canvasKey, next);
      if (result && result.ok) {
        setTermsEnabled(next);
        setTermsNote(next ? 'Applied on this canvas.' : 'Off for this canvas: every flag is shown. The words are kept.');
      } else {
        setTermsError(termError(result, 'Could not change Custom Terms.'));
      }
    } catch (e) {
      setTermsError(e && e.message ? e.message : 'Could not change Custom Terms.');
    }
    setTermsBusy(false);
  }

  async function handleChangeLanguage(event) {
    const next = event.target.value;
    setTermsBusy(true);
    setTermsError(null);
    try {
      const result = await setCanvasQaLanguage(canvas.canvasKey, next);
      if (result && result.ok) {
        setLanguageState(next);
        const chosen = languages.find((item) => item.id === next);
        setTermsNote(next === 'auto'
          ? 'Language follows each page’s lang attribute.'
          : `Spelling checks this canvas in ${chosen ? chosen.name : next}.`);
      } else {
        setTermsError(termError(result, 'Could not change the language.'));
      }
    } catch (e) {
      setTermsError(e && e.message ? e.message : 'Could not change the language.');
    }
    setTermsBusy(false);
  }

  async function handleTogglePack(packId, checked) {
    const next = packs
      .map((pack) => (pack.id === packId ? { ...pack, enabled: checked } : pack))
      .filter((pack) => pack.enabled)
      .map((pack) => pack.id);
    setTermsBusy(true);
    setTermsError(null);
    try {
      const result = await setCanvasQaPacks(canvas.canvasKey, next);
      if (result && result.ok) {
        setPacks((current) => current.map((pack) => {
          if (pack.id !== packId) return pack;
          return { ...pack, enabled: checked };
        }));
        setTermsNote(`${packId} ${checked ? 'enabled' : 'disabled'} for this canvas.`);
      } else {
        setTermsError(termError(result, 'Could not change the word packs.'));
      }
    } catch (e) {
      setTermsError(e && e.message ? e.message : 'Could not change the word packs.');
    }
    setTermsBusy(false);
  }

  async function handleRename() {
    const trimmed = name.trim();
    if (!trimmed || trimmed === canvas.canvasName) return;
    setRenameBusy(true);
    setRenameError(null);
    try {
      const result = await renameCanvas(canvas.canvasKey, trimmed);
      if (result && result.ok) {
        onRefresh();
      } else {
        setRenameError((result && result.error && result.error.message) || 'Could not rename.');
      }
    } catch (e) {
      setRenameError(e && e.message ? e.message : 'Could not rename.');
    }
    setRenameBusy(false);
  }

  async function handleMoveFolder() {
    setFolderBusy(true);
    setFolderError(null);
    try {
      const result = await assignCanvasFolder(canvas.canvasKey, folderName.trim());
      if (result && result.ok) {
        onRefresh();
      } else {
        setFolderError((result && result.error && result.error.message) || 'Could not move the canvas.');
      }
    } catch (e) {
      setFolderError(e && e.message ? e.message : 'Could not move the canvas.');
    }
    setFolderBusy(false);
  }

  async function handleClearPreview() {
    setPreviewNote(null);
    try {
      const result = await clearCanvasPreview(canvas.canvasKey);
      if (result && result.ok) {
        // Reflect the clear immediately: the status line is the whole point of
        // this control, so it must not keep claiming an image is stored.
        setPreviewCaptured(false);
        setPreviewReason(null);
        setPreviewNote('Preview cleared. The next ticket on this canvas captures a new one.');
        onRefresh();
      } else {
        setPreviewNote((result && result.error && result.error.message) || 'Could not clear the preview.');
      }
    } catch (e) {
      setPreviewNote(e && e.message ? e.message : 'Could not clear the preview.');
    }
  }

  async function handleAttachStyleGuide(event) {
    const next = event.target.value;
    setStyleBusy(true);
    setStyleError(null);
    try {
      const result = await setCanvasStyleGuide(canvas.canvasKey, next || null);
      if (result && result.ok) {
        setStyleGuideId(next);
        onRefresh();
      } else {
        setStyleError((result && result.error && result.error.message) || 'Could not attach the style guide.');
      }
    } catch (e) {
      setStyleError(e && e.message ? e.message : 'Could not attach the style guide.');
    }
    setStyleBusy(false);
  }

  async function handleSaveFields() {
    const filled = rows.filter((row) => row.fieldId || row.value.trim());
    for (const row of filled) {
      if (!row.fieldId) {
        setFieldsError('Choose a Jira field for every pre-filled value.');
        return;
      }
      if (!row.value.trim()) {
        setFieldsError('Every chosen field needs a value.');
        return;
      }
    }
    const catalogue = new Map(availableFields.map((field) => [field.id, field.name]));
    const prefillFields = filled.map((row) => ({
      fieldId: row.fieldId,
      fieldName: catalogue.get(row.fieldId) || '',
      value: row.value.trim(),
    }));

    setFieldsBusy(true);
    setFieldsError(null);
    setFieldsSaved(false);
    try {
      const result = await setCanvasConfig(canvas.canvasKey, prefillFields);
      if (result && result.ok) {
        setFieldsSaved(true);
      } else {
        setFieldsError((result && result.error && result.error.message) || 'Could not save fields.');
      }
    } catch (e) {
      setFieldsError(e && e.message ? e.message : 'Could not save fields.');
    }
    setFieldsBusy(false);
  }

  return (
    <section className="jt-canvas-page">
      <button type="button" className="jt-button jt-back" onClick={onBack}>
        ← All canvases
      </button>

      <header className="jt-canvas-head">
        <div className="jt-canvas-title">
          <h2>{canvas.canvasName}</h2>
          <span className="jt-chip">{canvas.canvasKey}</span>
        </div>
        <div className="jt-canvas-meta">
          {canvas.openCount} open / {canvas.ticketCount} total · {canvas.urlCount} {canvas.urlCount === 1 ? 'page' : 'pages'}
          {' · '}
          preview {previewCaptured === null ? 'checking…' : (previewCaptured ? 'stored' : 'not captured')}
          {canvas.seedKey && jiraBaseUrl && (
            <>
              {' · '}
              ticket{' '}
              <a
                href={buildBrowseUrl(jiraBaseUrl, canvas.seedKey)}
                title={`Open ${canvas.seedKey} in Jira`}
                onClick={(event) => {
                  event.preventDefault();
                  openExternal(buildBrowseUrl(jiraBaseUrl, canvas.seedKey));
                }}
              >
                {canvas.seedKey}
              </a>
            </>
          )}
        </div>
      </header>

      <div className="jt-folder-row">
        <span className="jt-form-label">Folder</span>
        <input
          className="jt-input"
          list="jt-folder-options"
          value={folderName}
          placeholder="No folder"
          onChange={(event) => setFolderName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              handleMoveFolder();
            }
          }}
        />
        <datalist id="jt-folder-options">
          {(folders || []).map((name) => <option key={name} value={name} />)}
        </datalist>
        <button
          type="button"
          className="jt-button"
          onClick={handleMoveFolder}
          disabled={folderBusy || folderName.trim() === (canvas.folder || '')}
        >
          {folderBusy ? 'Moving…' : 'Move'}
        </button>
      </div>
      {folderError && <div className="jt-banner jt-banner-error">{folderError}</div>}

      <div className="jt-tabs" role="tablist">
        {[
          ['pages', `Pages (${canvas.urlCount})`],
          ['tickets', 'Tickets'],
          ['fields', 'Canvas'],
          ['terms', 'QA pack'],
          ['access', 'Access'],
        ].filter(([id]) => id !== 'terms' || qaAvailable).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`jt-tab${tab === id ? ' jt-tab-active' : ''}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'pages' && (
        <div className="jt-tab-body">
          {(canvas.urls || []).length === 0 ? (
            <div className="jt-muted">No pages yet. Create a pin to record one.</div>
          ) : (
            (canvas.urls || []).map((item) => (
              <div className="jt-url-item" key={item.url}>
                <span className="jt-url-main">
                  {toSafeHttpUrl(item.url) ? (
                    <a
                      href={toSafeHttpUrl(item.url)}
                      onClick={(event) => {
                        event.preventDefault();
                        openExternal(item.url);
                      }}
                    >{item.url}</a>
                  ) : (
                    <span>{item.url}</span>
                  )}
                  {canvas.targetUrl && canvas.targetUrl === item.url && (
                    <span className="jt-chip jt-chip-small">Default</span>
                  )}
                </span>
                <span className="jt-url-count">
                  {item.ticketCount} {item.ticketCount === 1 ? 'ticket' : 'tickets'}
                </span>
                {toSafeHttpUrl(item.url) && (
                  <button
                    type="button"
                    className="jt-link-button"
                    onClick={() => openExternal(item.url)}
                  >
                    Open
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'tickets' && (
        <div className="jt-tab-body">
          <div className="jt-ticket-list-head">
            <span>
              {canvas.openCount} open of {canvas.ticketCount} {canvas.ticketCount === 1 ? 'ticket' : 'tickets'}
            </span>
            {jiraBaseUrl && buildJqlUrl && (
              <button
                type="button"
                className="jt-link-button"
                onClick={() => openExternal(buildJqlUrl(jiraBaseUrl, canvas.canvasKey))}
              >
                Open in Jira
              </button>
            )}
          </div>
          {ticketsBusy && <div className="jt-muted">Loading tickets…</div>}
          {ticketsError && <div className="jt-banner jt-banner-error">{ticketsError}</div>}
          {!ticketsBusy && !ticketsError && tickets.length === 0 && (
            <div className="jt-muted">No tickets yet. Pin something on the page to raise one.</div>
          )}
          {tickets.map((ticket) => (
            <div className="jt-ticket-row" key={ticket.key}>
              <a
                className="jt-ticket-key"
                href={buildBrowseUrl(jiraBaseUrl, ticket.key)}
                onClick={(event) => {
                  event.preventDefault();
                  openExternal(buildBrowseUrl(jiraBaseUrl, ticket.key));
                }}
              >
                {ticket.key}
              </a>
              <span className="jt-ticket-summary" title={ticket.summary}>
                {String(ticket.summary || '').replace(/^\[JiraTack\]\s*/i, '') || '—'}
              </span>
              <span className={`jt-chip jt-chip-status-${ticket.statusCategory || 'new'}`}>
                {ticket.status || '—'}
              </span>
            </div>
          ))}
          {ticketsTruncated && (
            <p className="jt-muted">Showing the first 100 tickets. Open the JQL search for the rest.</p>
          )}
        </div>
      )}

      {tab === 'fields' && (
        <div className="jt-tab-body">
          <div className="jt-preview-status">
            <strong>Card preview:</strong>{' '}
            {previewCaptured === null
              ? 'checking…'
              : (previewCaptured ? 'stored for this canvas' : 'not captured yet')}
            <button type="button" className="jt-link-button" onClick={handleClearPreview}>
              Clear
            </button>
          </div>
          {previewCaptured === false && previewReason && (
            <p className="jt-muted">Last attempt: {previewReason}</p>
          )}
          {previewNote && <p className="jt-muted">{previewNote}</p>}

          <label className="jt-form-field">
            <span>Canvas name</span>
            <div className="jt-rename-row">
              <input
                className="jt-input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    handleRename();
                  }
                }}
              />
              <button
                type="button"
                className="jt-button"
                onClick={handleRename}
                disabled={renameBusy || !name.trim() || name.trim() === canvas.canvasName}
              >
                {renameBusy ? 'Renaming…' : 'Rename'}
              </button>
            </div>
          </label>
          {renameError && <div className="jt-banner jt-banner-error">{renameError}</div>}

          <h3 className="jt-subhead">Pre-filled fields</h3>
          <FieldPrefillEditor
            availableFields={availableFields}
            rows={rows}
            onChange={setRows}
            loading={fieldsLoading}
            error={fieldsError}
          />
          {fieldsSaved && <div className="jt-banner jt-banner-success">Saved.</div>}
          <div className="jt-modal-actions">
            <button type="button" className="jt-button jt-button-primary" onClick={handleSaveFields} disabled={fieldsBusy}>
              {fieldsBusy ? 'Saving…' : 'Save fields'}
            </button>
          </div>

        </div>
      )}

      {tab === 'terms' && (
        <div className="jt-tab-body">
          <label className="jt-form-field">
            <span>Style guide</span>
            <select
              value={styleGuideId}
              disabled={styleBusy}
              onChange={handleAttachStyleGuide}
            >
              <option value="">No style guide</option>
              {styleGuides.map((guide) => (
                <option key={guide.id} value={guide.id}>{guide.name}</option>
              ))}
            </select>
            <p className="jt-muted">
              One shared guide per canvas: the style-guide scan compares the page against it.
              Editing a guide changes every canvas attached to it.
              {' '}
              <a className="jt-link-button" href="#/qa">Manage style guides</a>
            </p>
            {styleError && <div className="jt-banner jt-banner-error">{styleError}</div>}
          </label>

          <label className="jt-form-field">
            <span>Language</span>
            <select
              value={language}
              disabled={termsBusy}
              onChange={handleChangeLanguage}
            >
              <option value="auto">Auto — follow each page&apos;s language</option>
              {languages.map((item) => (
                <option key={item.id} value={item.id}>
                  {`${item.name} (${item.nativeName})`}
                </option>
              ))}
            </select>
            <p className="jt-muted">
              Auto uses each page&apos;s <code>lang</code> attribute, and English when a page
              declares none. Spelling is included for English (US), English (UK) and Spanish;
              a page in another language is reported and not checked.
            </p>
          </label>

          <div className="jt-preview-status">
            <strong>Custom Terms:</strong>{' '}
            {termsEnabled ? 'applied on this canvas' : 'off for this canvas'}
            <label className="jt-inline-check">
              <input
                type="checkbox"
                checked={termsEnabled}
                disabled={termsBusy}
                onChange={handleToggleTerms}
              />
              Apply on this canvas
            </label>
            <a className="jt-link-button" href="#/qa">
              Manage in QA settings
            </a>
          </div>
          <p className="jt-muted">
            Custom Terms, languages and glossaries are shared by every canvas and are
            edited in QA settings. This canvas only chooses whether to apply them.
          </p>
          {termsError && <div className="jt-banner jt-banner-error">{termsError}</div>}
          {termsNote && <p className="jt-muted">{termsNote}</p>}

          <div className="jt-form-field">
            <span>
              Glossaries{' '}
              <a className="jt-link-button" href="#/qa/glossaries">Manage glossaries</a>
            </span>
            {packs.length === 0 ? (
              <div className="jt-muted">No packs available.</div>
            ) : (
              packs.map((pack) => (
                <label className="jt-inline-check jt-pack-row" key={pack.id}>
                  <input
                    type="checkbox"
                    checked={Boolean(pack.enabled)}
                    disabled={termsBusy}
                    onChange={(event) => handleTogglePack(pack.id, event.target.checked)}
                  />
                  <span>
                    <strong>{pack.name}</strong>
                    {` \u2014 ${pack.description} (${pack.wordCount} words)`}
                  </span>
                </label>
              ))
            )}
            {packs.some((pack) => pack.sample) && (
              <p className="jt-muted">
                Sample packs prove the pipeline; they are not licensed dictionaries and must be
                replaced before release.
              </p>
            )}
          </div>
        </div>
      )}

      {tab === 'access' && (
        <div className="jt-tab-body">
          <h3 className="jt-subhead">Share this canvas</h3>
          <div className="jt-access-row">
            <button type="button" className="jt-button" onClick={() => onOpenJira(canvas)}>
              Open tickets in Jira
            </button>
            <button type="button" className="jt-button" onClick={() => onGuestLink()}>
              Invite a guest
            </button>
          </div>
          <p className="jt-muted">
            The bookmarklet and extension are generated from the <strong>Install JiraTack</strong>
            {' '}section above; select this canvas there to keep the link scoped to it.
          </p>
        </div>
      )}
    </section>
  );
}
