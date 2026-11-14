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
  addCanvasQaTerm,
  removeCanvasQaTerm,
  importCanvasQaTerms,
  setCanvasQaPacks,
  setCanvasQaLanguage,
  uploadCanvasQaLanguage,
  deleteCanvasQaLanguage,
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
export default function CanvasDetail({ canvas, initialTab, folders, jiraBaseUrl, buildJqlUrl, onBack, onRefresh, onOpenJira, onGuestLink }) {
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
  const [styleColours, setStyleColours] = useState('');
  const [styleFonts, setStyleFonts] = useState('');
  const [styleBusy, setStyleBusy] = useState(false);
  const [styleSaved, setStyleSaved] = useState(false);
  const [styleError, setStyleError] = useState(null);

  const [terms, setTerms] = useState([]);
  const [termsEnabled, setTermsEnabled] = useState(true);
  const [termsBusy, setTermsBusy] = useState(false);
  const [termsError, setTermsError] = useState(null);
  const [termsNote, setTermsNote] = useState(null);
  const [newWord, setNewWord] = useState('');
  const [newDefinition, setNewDefinition] = useState('');
  const [importText, setImportText] = useState('');
  const [importReport, setImportReport] = useState(null);
  const [packs, setPacks] = useState([]);
  const [language, setLanguageState] = useState('auto');
  const [languages, setLanguages] = useState([]);
  const [langName, setLangName] = useState('');
  const [langLicence, setLangLicence] = useState('');
  const [langAff, setLangAff] = useState('');
  const [langDic, setLangDic] = useState('');
  const [langBusy, setLangBusy] = useState(false);
  const [langNote, setLangNote] = useState(null);

  useEffect(() => {
    setName(canvas.canvasName);
    setFolderName(canvas.folder || '');
  }, [canvas.canvasName, canvas.folder]);

  useEffect(() => {
    if (initialTab === 'fields') setTab('fields');
  }, [initialTab]);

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

  async function handleAddTerm() {
    const word = newWord.trim();
    if (!word) return;
    setTermsBusy(true);
    setTermsError(null);
    try {
      const result = await addCanvasQaTerm(canvas.canvasKey, word, newDefinition.trim());
      if (result && result.ok) {
        setTerms((result.data && result.data.words) || []);
        setNewWord('');
        setNewDefinition('');
        setTermsNote(`"${word}" is now treated as correct on this site.`);
      } else {
        setTermsError(termError(result, 'Could not add that word.'));
      }
    } catch (e) {
      setTermsError(e && e.message ? e.message : 'Could not add that word.');
    }
    setTermsBusy(false);
  }

  async function handleRemoveTerm(word) {
    setTermsBusy(true);
    setTermsError(null);
    try {
      const result = await removeCanvasQaTerm(canvas.canvasKey, word);
      if (result && result.ok) {
        setTerms((result.data && result.data.words) || []);
        setTermsNote(`"${word}" will be flagged again.`);
      } else {
        setTermsError(termError(result, 'Could not remove that word.'));
      }
    } catch (e) {
      setTermsError(e && e.message ? e.message : 'Could not remove that word.');
    }
    setTermsBusy(false);
  }

  async function reloadTerms() {
    const result = await getCanvasQaTerms(canvas.canvasKey);
    if (result && result.ok && result.data) {
      setTerms(result.data.words || []);
      setTermsEnabled(result.data.enabled !== false);
      setPacks(result.data.packs || []);
      setLanguageState(result.data.language || 'auto');
      setLanguages(result.data.languages || []);
    }
  }

  async function handleLanguageFile(kind, event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      if (kind === 'aff') setLangAff(text);
      else setLangDic(text);
      setLangNote(`Read ${file.name} (${Math.round(file.size / 1024)} KB).`);
    } catch (e) {
      setLangNote('That file could not be read.');
    }
  }

  async function handleUploadLanguage() {
    if (!langName.trim() || !langAff || !langDic) {
      setLangNote('A name and both files are required.');
      return;
    }
    setLangBusy(true);
    setLangNote(null);
    try {
      const result = await uploadCanvasQaLanguage(langName.trim(), langAff, langDic, langLicence.trim());
      if (result && result.ok) {
        setLangName('');
        setLangLicence('');
        setLangAff('');
        setLangDic('');
        setLangNote('Language added. It is available to every canvas; select it above.');
        await reloadTerms();
      } else {
        setLangNote((result && result.error && result.error.message) || 'That dictionary could not be added.');
      }
    } catch (e) {
      setLangNote(e && e.message ? e.message : 'That dictionary could not be added.');
    }
    setLangBusy(false);
  }

  async function handleDeleteLanguage(id) {
    setLangBusy(true);
    setLangNote(null);
    try {
      const result = await deleteCanvasQaLanguage(id);
      if (result && result.ok) {
        setLangNote('Language removed.');
        await reloadTerms();
      } else {
        setLangNote((result && result.error && result.error.message) || 'That language could not be removed.');
      }
    } catch (e) {
      setLangNote(e && e.message ? e.message : 'That language could not be removed.');
    }
    setLangBusy(false);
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

  async function handleImport(dryRun) {
    if (!importText.trim()) return;
    setTermsBusy(true);
    setTermsError(null);
    setImportReport(null);
    try {
      const result = await importCanvasQaTerms(canvas.canvasKey, importText, dryRun);
      if (result && result.ok && result.data) {
        setImportReport(result.data);
        if (!dryRun) {
          setTerms(result.data.words || []);
          setTermsNote(`${result.data.added} added.`);
        }
      } else {
        setTermsError(termError(result, 'That file could not be imported.'));
      }
    } catch (e) {
      setTermsError(e && e.message ? e.message : 'That file could not be imported.');
    }
    setTermsBusy(false);
  }

  async function handleImportFile(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      setImportText(text);
      setImportReport(null);
    } catch (e) {
      setTermsError('That file could not be read.');
    }
  }

  useEffect(() => {
    let alive = true;
    setFieldsLoading(true);
    Promise.all([listAvailableTextFields(), getCanvasConfig(canvas.canvasKey)])
      .then(([catalogue, stored]) => {
        if (!alive) return;
        const fields = catalogue && catalogue.ok && catalogue.data ? catalogue.data.fields || [] : [];
        setAvailableFields(fields);
        if (catalogue && !catalogue.ok) {
          setFieldsError((catalogue.error && catalogue.error.message) || 'Fields could not be loaded.');
        }
        if (stored && stored.ok && stored.data) {
          setPreviewCaptured(Boolean(stored.data.thumbnailCaptured));
          setPreviewReason(stored.data.thumbnailNote || null);
        }
        const prefill = stored && stored.ok && stored.data ? stored.data.prefillFields || [] : [];
        setRows(prefill.map((field, index) => ({
          key: `stored-${index}`,
          fieldId: field.fieldId || '',
          value: field.value || '',
        })));
        const guide = stored && stored.ok && stored.data ? stored.data.styleGuide || {} : {};
        setStyleColours((guide.colours || []).join('\n'));
        setStyleFonts((guide.fonts || []).join('\n'));
      })
      .catch(() => {
        if (alive) setFieldsError('Fields could not be loaded.');
      })
      .finally(() => {
        if (alive) setFieldsLoading(false);
      });
    return () => { alive = false; };
  }, [canvas.canvasKey]);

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

  async function handleSaveStyleGuide() {
    setStyleBusy(true);
    setStyleError(null);
    setStyleSaved(false);
    const colours = styleColours.split('\n').map((line) => line.trim()).filter(Boolean);
    const fonts = styleFonts.split('\n').map((line) => line.trim()).filter(Boolean);
    try {
      const result = await setCanvasStyleGuide(canvas.canvasKey, colours, fonts);
      if (!result || !result.ok) {
        setStyleError((result && result.error && result.error.message) || 'Could not save the style guide.');
      } else {
        setStyleSaved(true);
      }
    } catch (e) {
      setStyleError(e && e.message ? e.message : 'Could not save the style guide.');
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
          preview {previewCaptured === null ? 'unknown' : (previewCaptured ? 'stored' : 'not captured')}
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
          ['fields', 'Fields'],
          ['terms', 'Words'],
          ['access', 'Access'],
        ].map(([id, label]) => (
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
                <span className="jt-url-count">
                  ({item.ticketCount} {item.ticketCount === 1 ? 'ticket' : 'tickets'})
                </span>
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'fields' && (
        <div className="jt-tab-body">
          <div className="jt-preview-status">
            <strong>Card preview:</strong>{' '}
            {previewCaptured === null
              ? 'state unavailable'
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
          <p className="jt-muted">
            Values are added to every new ticket on this canvas. A value is written to the field
            when it is on the Create screen for the ticket's type; otherwise it goes into the
            description.
          </p>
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

          <h3 className="jt-subhead">Style guide (QA pack)</h3>
          <p className="jt-muted">
            The colours and font families this canvas is expected to use. The QA style-guide scan
            compares the page against this list; leave it empty to use the page&apos;s own design
            tokens instead. One entry per line — hex or rgb() colours, font family names.
          </p>
          <label className="jt-field">
            <span className="jt-field-label">Colours</span>
            <textarea
              className="jt-input"
              rows={4}
              spellCheck="false"
              placeholder={'#0052cc\n#172b4d\nrgb(255, 171, 0)'}
              value={styleColours}
              onChange={(event) => setStyleColours(event.target.value)}
            />
          </label>
          <label className="jt-field">
            <span className="jt-field-label">Fonts</span>
            <textarea
              className="jt-input"
              rows={3}
              spellCheck="false"
              placeholder={'Inter\nRoboto Mono'}
              value={styleFonts}
              onChange={(event) => setStyleFonts(event.target.value)}
            />
          </label>
          {styleError && <div className="jt-banner jt-banner-error">{styleError}</div>}
          {styleSaved && <div className="jt-banner jt-banner-success">Style guide saved.</div>}
          <div className="jt-modal-actions">
            <button
              type="button"
              className="jt-button"
              onClick={handleSaveStyleGuide}
              disabled={styleBusy}
            >
              {styleBusy ? 'Saving…' : 'Save style guide'}
            </button>
          </div>


        </div>
      )}

      {tab === 'terms' && (
        <div className="jt-tab-body">
          <label className="jt-form-field">
            <span>Language</span>
            <select
              value={language}
              disabled={termsBusy}
              onChange={handleChangeLanguage}
            >
              <option value="auto">Auto — follow each page&apos;s lang</option>
              {languages.map((item) => (
                <option key={item.id} value={item.id}>
                  {`${item.name} (${item.nativeName})`}
                </option>
              ))}
            </select>
            <p className="jt-muted">
              Auto uses the page&apos;s <code>lang</code> attribute and falls back to English. A page in
              a language with no dictionary is not checked, rather than checked as English.
            </p>
          </label>

          {languages.some((item) => item.bundled === false) && (
            <div className="jt-form-field">
              <span>Uploaded languages</span>
              {languages.filter((item) => item.bundled === false).map((item) => (
                <div className="jt-url-item" key={item.id}>
                  <span>
                    <strong>{item.name}</strong>
                    {item.licence ? ` — ${item.licence}` : ''}
                  </span>
                  <span className="jt-url-count">
                    {[`v${item.version}`, item.bytes ? `${Math.round(item.bytes / 1024)} KB` : '', item.uploadedBy || '']
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                  <button
                    type="button"
                    className="jt-link-button"
                    disabled={langBusy}
                    onClick={() => handleDeleteLanguage(item.id)}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="jt-form-field">
            <span>Add a language (Jira admins)</span>
            <input
              type="text"
              placeholder="Language name (e.g. French)"
              value={langName}
              maxLength={60}
              onChange={(event) => setLangName(event.target.value)}
            />
            <input
              type="text"
              placeholder="Source / licence note (optional)"
              value={langLicence}
              maxLength={200}
              onChange={(event) => setLangLicence(event.target.value)}
            />
            <label className="jt-muted">
              .aff file (up to 2 MB)
              <input type="file" accept=".aff,text/plain" onChange={(event) => handleLanguageFile('aff', event)} />
            </label>
            <label className="jt-muted">
              .dic file (up to 6 MB)
              <input type="file" accept=".dic,text/plain" onChange={(event) => handleLanguageFile('dic', event)} />
            </label>
            <button
              type="button"
              disabled={langBusy || !langName.trim() || !langAff || !langDic}
              onClick={handleUploadLanguage}
            >
              {langBusy ? 'Adding\u2026' : 'Add language'}
            </button>
            <p className="jt-muted">
              Hunspell pairs only. The pair is parsed before it is stored; a file that does not load
              is refused. A language cannot be removed while a canvas uses it.
            </p>
          </div>
          {langNote && <p className="jt-muted">{langNote}</p>}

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
          </div>
          <p className="jt-muted">
            Shared by every canvas on this site: brand names, products, proper nouns. Switching it
            off shows every flag and keeps the words.
          </p>
          {termsError && <div className="jt-banner jt-banner-error">{termsError}</div>}
          {termsNote && <p className="jt-muted">{termsNote}</p>}

          <div className="jt-rename-row">
            <input
              type="text"
              placeholder="Word"
              value={newWord}
              maxLength={40}
              onChange={(event) => setNewWord(event.target.value)}
            />
            <input
              type="text"
              placeholder="Definition (optional)"
              value={newDefinition}
              maxLength={280}
              onChange={(event) => setNewDefinition(event.target.value)}
            />
            <button type="button" disabled={termsBusy || !newWord.trim()} onClick={handleAddTerm}>
              Add
            </button>
          </div>

          <div className="jt-term-list">
            {terms.length === 0 ? (
              <div className="jt-muted">No words yet.</div>
            ) : (
              terms.map((term) => (
                <div className="jt-url-item" key={term.word}>
                  <span>
                    <strong>{term.word}</strong>
                    {term.definition ? ` — ${term.definition}` : ''}
                  </span>
                  <span className="jt-url-count">
                    {[term.addedBy || 'unknown', term.source || 'manual'].join(' · ')}
                  </span>
                  <button
                    type="button"
                    className="jt-link-button"
                    disabled={termsBusy}
                    onClick={() => handleRemoveTerm(term.word)}
                  >
                    Remove
                  </button>
                </div>
              ))
            )}
          </div>

          <div className="jt-form-field">
            <span>Sector packs</span>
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
                    {` — ${pack.description} (${pack.wordCount} words)`}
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

          <label className="jt-form-field">
            <span>Import a glossary (CSV: word,definition)</span>
            <input type="file" accept=".csv,text/csv" onChange={handleImportFile} />
            <textarea
              rows={4}
              value={importText}
              placeholder="word,definition"
              onChange={(event) => {
                setImportText(event.target.value);
                setImportReport(null);
              }}
            />
          </label>
          <div className="jt-rename-row">
            <button
              type="button"
              disabled={termsBusy || !importText.trim()}
              onClick={() => handleImport(true)}
            >
              Preview
            </button>
            <button
              type="button"
              disabled={termsBusy || !importText.trim()}
              onClick={() => handleImport(false)}
            >
              Import
            </button>
          </div>
          {importReport && (
            <p className="jt-muted">
              {`${importReport.added} added · ${importReport.duplicates} already there`}
              {importReport.rejected && importReport.rejected.length > 0
                ? ` · ${importReport.rejected.length} rejected (${importReport.rejected
                  .slice(0, 3)
                  .map((row) => `row ${row.row}: ${row.reason}`)
                  .join('; ')})`
                : ''}
              {importReport.preview ? ' — preview only' : ''}
            </p>
          )}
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
