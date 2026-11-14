import React, { useEffect, useState } from 'react';
import {
  getQaSettings,
  addQaTerm,
  removeQaTerm,
  importQaTerms,
  uploadCanvasQaLanguage,
  deleteCanvasQaLanguage,
} from '../api';

/**
 * QA settings: the things shared by every canvas.
 *
 * Custom Terms, language packs and the sector catalogue are installation-wide,
 * so they are edited here. A canvas only *applies* them: its Words tab has the
 * switch and the selects, not the uploads.
 */
export default function QaSettings({ isAdmin, onBack }) {
  const [words, setWords] = useState([]);
  const [languages, setLanguages] = useState([]);
  const [packs, setPacks] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [note, setNote] = useState(null);

  const [newWord, setNewWord] = useState('');
  const [newDefinition, setNewDefinition] = useState('');
  const [importText, setImportText] = useState('');
  const [importReport, setImportReport] = useState(null);

  const [langName, setLangName] = useState('');
  const [langLicence, setLangLicence] = useState('');
  const [langAff, setLangAff] = useState('');
  const [langDic, setLangDic] = useState('');

  function messageOf(result, fallback) {
    return (result && result.error && result.error.message) || fallback;
  }

  async function load() {
    setBusy(true);
    setError(null);
    try {
      const result = await getQaSettings();
      if (result && result.ok && result.data) {
        setWords(result.data.words || []);
        setLanguages(result.data.languages || []);
        setPacks(result.data.packs || []);
      } else {
        setError(messageOf(result, 'QA settings could not be loaded.'));
      }
    } catch (e) {
      setError(e && e.message ? e.message : 'QA settings could not be loaded.');
    }
    setBusy(false);
  }

  useEffect(() => {
    load();
  }, []);

  async function withBusy(work, fallback) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e && e.message ? e.message : fallback);
    }
    setBusy(false);
  }

  async function handleAddWord() {
    const word = newWord.trim();
    if (!word) return;
    await withBusy(async () => {
      const result = await addQaTerm(word, newDefinition.trim());
      if (result && result.ok) {
        setWords((result.data && result.data.words) || []);
        setNewWord('');
        setNewDefinition('');
        setNote(`"${word}" is now treated as correct on every canvas.`);
      } else {
        setError(messageOf(result, 'Could not add that word.'));
      }
    }, 'Could not add that word.');
  }

  async function handleRemoveWord(word) {
    await withBusy(async () => {
      const result = await removeQaTerm(word);
      if (result && result.ok) {
        setWords((result.data && result.data.words) || []);
        setNote(`"${word}" will be flagged again.`);
      } else {
        setError(messageOf(result, 'Could not remove that word.'));
      }
    }, 'Could not remove that word.');
  }

  async function handleImport(dryRun) {
    if (!importText.trim()) return;
    await withBusy(async () => {
      setImportReport(null);
      const result = await importQaTerms(importText, dryRun);
      if (result && result.ok && result.data) {
        setImportReport(result.data);
        if (!dryRun) {
          setWords(result.data.words || []);
          setNote(`${result.data.added} added.`);
        }
      } else {
        setError(messageOf(result, 'That file could not be imported.'));
      }
    }, 'That file could not be imported.');
  }

  async function handleImportFile(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      setImportText(await file.text());
      setImportReport(null);
    } catch (e) {
      setError('That file could not be read.');
    }
  }

  async function handleLanguageFile(kind, event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      if (kind === 'aff') setLangAff(text);
      else setLangDic(text);
      setNote(`Read ${file.name} (${Math.round(file.size / 1024)} KB).`);
    } catch (e) {
      setError('That file could not be read.');
    }
  }

  async function handleUploadLanguage() {
    if (!langName.trim() || !langAff || !langDic) {
      setError('A name and both files are required.');
      return;
    }
    await withBusy(async () => {
      const result = await uploadCanvasQaLanguage(langName.trim(), langAff, langDic, langLicence.trim());
      if (result && result.ok) {
        setLangName('');
        setLangLicence('');
        setLangAff('');
        setLangDic('');
        setNote('Language added. It is available to every canvas.');
        await load();
      } else {
        setError(messageOf(result, 'That dictionary could not be added.'));
      }
    }, 'That dictionary could not be added.');
  }

  async function handleDeleteLanguage(id) {
    await withBusy(async () => {
      const result = await deleteCanvasQaLanguage(id);
      if (result && result.ok) {
        setNote('Language removed.');
        await load();
      } else {
        setError(messageOf(result, 'That language could not be removed.'));
      }
    }, 'That language could not be removed.');
  }

  const uploaded = languages.filter((language) => language.bundled === false);

  return (
    <div className="jt-qa-settings">
      <div className="jt-section-head">
        <h2>QA settings</h2>
        <button type="button" className="jt-button" onClick={onBack}>
          Back to canvases
        </button>
      </div>
      <p className="jt-muted">
        These are shared by every canvas. A canvas chooses whether to apply them on its Words tab.
      </p>

      {error && <div className="jt-banner jt-banner-error">{error}</div>}
      {note && <p className="jt-muted">{note}</p>}

      <section className="jt-section">
        <h3>Custom Terms</h3>
        <p className="jt-muted">
          Brand names, products and proper nouns that are correct on this site. A term suppresses
          the finding everywhere; each canvas can switch the list off.
        </p>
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
          <button type="button" disabled={busy || !newWord.trim()} onClick={handleAddWord}>
            Add
          </button>
        </div>

        <div className="jt-term-list">
          {words.length === 0 ? (
            <div className="jt-muted">No words yet.</div>
          ) : (
            words.map((term) => (
              <div className="jt-url-item" key={term.word}>
                <span>
                  <strong>{term.word}</strong>
                  {term.definition ? ` \u2014 ${term.definition}` : ''}
                </span>
                <span className="jt-url-count">
                  {[term.addedBy || 'unknown', term.source || 'manual'].join(' \u00b7 ')}
                </span>
                <button
                  type="button"
                  className="jt-link-button"
                  disabled={busy}
                  onClick={() => handleRemoveWord(term.word)}
                >
                  Remove
                </button>
              </div>
            ))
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
          <button type="button" disabled={busy || !importText.trim()} onClick={() => handleImport(true)}>
            Preview
          </button>
          <button type="button" disabled={busy || !importText.trim()} onClick={() => handleImport(false)}>
            Import
          </button>
        </div>
        {importReport && (
          <p className="jt-muted">
            {`${importReport.added} added \u00b7 ${importReport.duplicates} already there`}
            {importReport.rejected && importReport.rejected.length > 0
              ? ` \u00b7 ${importReport.rejected.length} rejected (${importReport.rejected
                .slice(0, 3)
                .map((row) => `row ${row.row}: ${row.reason}`)
                .join('; ')})`
              : ''}
            {importReport.preview ? ' \u2014 preview only' : ''}
          </p>
        )}
      </section>

      <section className="jt-section">
        <h3>Languages</h3>
        <p className="jt-muted">
          A language is a Hunspell <code>.aff</code> + <code>.dic</code> pair. English and Spanish
          ship with JiraTack; anything else must be added here by a Jira admin.
        </p>

        {uploaded.length > 0 && (
          <div className="jt-term-list">
            {uploaded.map((language) => (
              <div className="jt-url-item" key={language.id}>
                <span>
                  <strong>{language.name}</strong>
                  {language.licence ? ` \u2014 ${language.licence}` : ''}
                </span>
                <span className="jt-url-count">
                  {[`v${language.version}`, language.bytes ? `${Math.round(language.bytes / 1024)} KB` : '', language.uploadedBy || '']
                    .filter(Boolean)
                    .join(' \u00b7 ')}
                </span>
                {isAdmin && (
                  <button
                    type="button"
                    className="jt-link-button"
                    disabled={busy}
                    onClick={() => handleDeleteLanguage(language.id)}
                  >
                    Remove
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {isAdmin ? (
          <>
            <div className="jt-rename-row">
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
            </div>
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
              disabled={busy || !langName.trim() || !langAff || !langDic}
              onClick={handleUploadLanguage}
            >
              {busy ? 'Adding\u2026' : 'Add language'}
            </button>
            <p className="jt-muted">
              The pair is parsed before it is stored; a file that does not load is refused. A
              language cannot be removed while a canvas uses it.
            </p>
          </>
        ) : (
          <p className="jt-muted">Only a Jira admin can add or remove a language.</p>
        )}
      </section>

      <section className="jt-section">
        <h3>Sector packs</h3>
        <p className="jt-muted">
          Word lists shipped with JiraTack. A canvas enables the ones it needs on its Words tab.
        </p>
        <div className="jt-term-list">
          {packs.map((pack) => (
            <div className="jt-url-item" key={pack.id}>
              <span>
                <strong>{pack.name}</strong>
                {` \u2014 ${pack.description}`}
              </span>
              <span className="jt-url-count">
                {[`${pack.wordCount} words`, pack.licence, pack.sample ? 'sample' : ''].filter(Boolean).join(' \u00b7 ')}
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
