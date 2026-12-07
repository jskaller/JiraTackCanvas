import React, { useEffect, useState } from 'react';
import {
  getQaSettings,
  addQaTerm,
  removeQaTerm,
  importQaTerms,
  uploadQaGlossary,
  deleteQaGlossary,
  createQaStyleGuide,
  updateQaStyleGuide,
  deleteQaStyleGuide,
  setQaInstalledLanguages,
} from '../api';

/**
 * QA settings: the things shared by every canvas.
 *
 * Custom Terms, glossaries and the sector catalogue are installation-wide, so
 * they are edited here. A canvas only *applies* them: its Words tab has the
 * switch and the selects.
 *
 * Dictionaries are downloaded, not uploaded (D94): the bundled English and
 * Spanish lists are always available, and an admin can install other free
 * languages permanently for the installation. A page can also download one
 * temporarily from the QA dock.
 */
export default function QaSettings({ isAdmin, onBack }) {
  const [words, setWords] = useState([]);
  const [packs, setPacks] = useState([]);
  const [languages, setLanguages] = useState([]);
  const [installed, setInstalled] = useState([]);
  const [catalogue, setCatalogue] = useState([]);
  const [guides, setGuides] = useState([]);
  const [guideName, setGuideName] = useState('');
  const [guideColours, setGuideColours] = useState('');
  const [guideFonts, setGuideFonts] = useState('');
  const [editingGuideId, setEditingGuideId] = useState(null);
  const [guideError, setGuideError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [note, setNote] = useState(null);

  const [newWord, setNewWord] = useState('');
  const [newDefinition, setNewDefinition] = useState('');
  const [importText, setImportText] = useState('');
  const [importReport, setImportReport] = useState(null);

  const [glossName, setGlossName] = useState('');
  const [glossText, setGlossText] = useState('');
  const [glossReport, setGlossReport] = useState(null);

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
        setPacks(result.data.packs || []);
        setLanguages(result.data.languages || []);
        setInstalled(result.data.installedLanguages || []);
        setCatalogue(result.data.dictionaryCatalogue || []);
        setGuides(result.data.styleGuides || []);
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

  // A deep link from a canvas ("Manage glossaries") lands on the section it
  // names, not at the top of a long settings page.
  useEffect(() => {
    if (!/\/glossaries$/.test(String(window.location.hash || ''))) return;
    const target = document.getElementById('qa-glossaries');
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'start' });
    }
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

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(value / 1024))} KB`;
  }

  async function handleInstallDictionary(code, install) {
    const next = install
      ? Array.from(new Set([...installed, code]))
      : installed.filter((item) => item !== code);
    await withBusy(async () => {
      const result = await setQaInstalledLanguages(next);
      if (result && result.ok) {
        setInstalled(result.data && result.data.installedLanguages ? result.data.installedLanguages : next);
        await load();
        setNote(install
          ? 'Dictionary installed permanently for this installation.'
          : 'Dictionary removed. Pages in that language will ask again.');
      } else {
        setError(messageOf(result, 'Could not change the installed dictionaries.'));
      }
    }, 'Could not change the installed dictionaries.');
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

  function resetGuideForm() {
    setEditingGuideId(null);
    setGuideName('');
    setGuideColours('');
    setGuideFonts('');
    setGuideError(null);
  }

  function editGuide(guide) {
    setEditingGuideId(guide.id);
    setGuideName(guide.name || '');
    setGuideColours((guide.colours || []).join('\n'));
    setGuideFonts((guide.fonts || []).join('\n'));
    setGuideError(null);
  }

  async function saveGuide() {
    const colours = guideColours.split('\n').map((line) => line.trim()).filter(Boolean);
    const fonts = guideFonts.split('\n').map((line) => line.trim()).filter(Boolean);
    await withBusy(async () => {
      const result = editingGuideId
        ? await updateQaStyleGuide(editingGuideId, { name: guideName, colours, fonts })
        : await createQaStyleGuide(guideName, colours, fonts);
      if (result && result.ok) {
        resetGuideForm();
        setNote(editingGuideId ? 'Style guide updated.' : 'Style guide created.');
        await load();
      } else {
        setGuideError((result && result.error && result.error.message) || 'That style guide could not be saved.');
      }
    }, 'That style guide could not be saved.');
  }

  async function removeGuide(guide) {
    await withBusy(async () => {
      const result = await deleteQaStyleGuide(guide.id);
      if (result && result.ok) {
        setNote('Style guide removed.');
        await load();
      } else {
        setGuideError((result && result.error && result.error.message) || 'That style guide could not be removed.');
      }
    }, 'That style guide could not be removed.');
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

  async function handleGlossaryFile(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      setGlossText(await file.text());
      setGlossReport(null);
    } catch (e) {
      setError('That file could not be read.');
    }
  }

  async function handleUploadGlossary() {
    if (!glossName.trim() || !glossText.trim()) {
      setError('A name and a word list are required.');
      return;
    }
    await withBusy(async () => {
      setGlossReport(null);
      const result = await uploadQaGlossary(glossName.trim(), glossText);
      if (result && result.ok) {
        setGlossName('');
        setGlossText('');
        setGlossReport(result.data || null);
        setNote('Glossary added. Enable it on each canvas that needs it.');
        await load();
      } else {
        setError(messageOf(result, 'That glossary could not be added.'));
      }
    }, 'That glossary could not be added.');
  }

  async function handleDeleteGlossary(id) {
    await withBusy(async () => {
      const result = await deleteQaGlossary(id);
      if (result && result.ok) {
        setNote('Glossary removed.');
        await load();
      } else {
        setError(messageOf(result, 'That glossary could not be removed.'));
      }
    }, 'That glossary could not be removed.');
  }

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
                {isAdmin && (
                  <button
                    type="button"
                    className="jt-link-button"
                    disabled={busy}
                    onClick={() => handleRemoveWord(term.word)}
                  >
                    Remove
                  </button>
                )}
              </div>
            ))
          )}
        </div>

        {isAdmin && (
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
        )}
        {isAdmin && (
        <div className="jt-rename-row">
          <button type="button" disabled={busy || !importText.trim()} onClick={() => handleImport(true)}>
            Preview
          </button>
          <button type="button" disabled={busy || !importText.trim()} onClick={() => handleImport(false)}>
            Import
          </button>
        </div>)}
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
        <h3>Style guides</h3>
        <p className="jt-muted">
          One canonical guide per client or design system. A canvas attaches one, and editing it
          changes what every attached canvas is checked against.
        </p>

        <div className="jt-term-list">
          {guides.length === 0 ? (
            <div className="jt-muted">No style guides yet.</div>
          ) : (
            guides.map((guide) => (
              <div className="jt-url-item" key={guide.id}>
                <span>
                  <strong>{guide.name}</strong>
                  {` \u2014 ${(guide.colours || []).length} colours, ${(guide.fonts || []).length} fonts`}
                </span>
                <span className="jt-url-count">
                  {guide.usedBy === 1 ? '1 canvas' : `${guide.usedBy || 0} canvases`}
                </span>
                <button type="button" className="jt-link-button" onClick={() => editGuide(guide)}>
                  Edit
                </button>
                {isAdmin && (
                  <button
                    type="button"
                    className="jt-link-button"
                    disabled={busy}
                    onClick={() => removeGuide(guide)}
                  >
                    Remove
                  </button>
                )}
              </div>
            ))
          )}
        </div>

        <div className="jt-form-field">
          <span>{editingGuideId ? 'Edit style guide' : 'New style guide'}</span>
          <input
            className="jt-input"
            type="text"
            placeholder="Name (e.g. Montefiore design system)"
            value={guideName}
            maxLength={60}
            onChange={(event) => setGuideName(event.target.value)}
          />
          <textarea
            className="jt-input"
            rows={4}
            spellCheck="false"
            placeholder={'Colours, one per line\n#0052cc\n#172b4d'}
            value={guideColours}
            onChange={(event) => setGuideColours(event.target.value)}
          />
          <textarea
            className="jt-input"
            rows={3}
            spellCheck="false"
            placeholder={'Fonts, one per line\nInter\nRoboto Mono'}
            value={guideFonts}
            onChange={(event) => setGuideFonts(event.target.value)}
          />
          {guideError && <div className="jt-banner jt-banner-error">{guideError}</div>}
          <div className="jt-modal-actions">
            <button
              type="button"
              className="jt-button jt-button-primary"
              disabled={busy || !guideName.trim()}
              onClick={saveGuide}
            >
              {editingGuideId ? 'Save guide' : 'Create guide'}
            </button>
            {editingGuideId && (
              <button type="button" className="jt-button" onClick={resetGuideForm}>
                Cancel
              </button>
            )}
          </div>
        </div>
      </section>

      <section className="jt-section" id="qa-dictionaries">
        <h3>Dictionaries</h3>
        <p className="jt-muted">
          Spelling checks a page in the language it declares. English (US), English (UK)
          and Spanish are included. Other free dictionaries can be installed permanently
          here, or downloaded for a single page from the QA dock; the dictionary is
          fetched from its published source, never uploaded.
        </p>
        <div className="jt-term-list">
          {languages.length === 0 ? (
            <div className="jt-muted">No languages reported.</div>
          ) : (
            languages.map((language) => {
              const entry = catalogue.find((item) => item.id === language.id) || null;
              return (
                <div className="jt-url-item" key={language.id}>
                  <span>
                    <strong>{language.name}</strong>
                    {` \u2014 ${language.id}`}
                    {language.bundled ? ' · included' : ' · installed'}
                  </span>
                  <span className="jt-url-count">
                    {entry
                      ? [entry.licence, formatBytes(entry.affBytes + entry.dicBytes)].filter(Boolean).join(' \u00b7 ')
                      : (language.nativeName || '')}
                  </span>
                  {isAdmin && !language.bundled && (
                    <button
                      type="button"
                      className="jt-link-button"
                      disabled={busy}
                      onClick={() => handleInstallDictionary(language.id, false)}
                    >
                      Remove
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>

        {!isAdmin && (
          <p className="jt-muted">An admin can install more languages permanently for this installation.</p>
        )}

        {isAdmin && (
          <>
            <h4>Available to install</h4>
            {catalogue.filter((entry) => !installed.includes(entry.id)).length === 0 ? (
              <div className="jt-muted">Every available dictionary is installed.</div>
            ) : (
              <div className="jt-term-list">
                {catalogue.filter((entry) => !installed.includes(entry.id)).map((entry) => (
                  <div className="jt-url-item" key={entry.id}>
                    <span>
                      <strong>{entry.name}</strong>
                      {` \u2014 ${entry.nativeName}`}
                    </span>
                    <span className="jt-url-count">
                      {[entry.licence, formatBytes(entry.affBytes + entry.dicBytes)].filter(Boolean).join(' \u00b7 ')}
                    </span>
                    <button
                      type="button"
                      className="jt-button"
                      disabled={busy}
                      onClick={() => handleInstallDictionary(entry.id, true)}
                    >
                      Install
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </section>

      <section className="jt-section" id="qa-glossaries">
        <h3>Glossaries</h3>
        <p className="jt-muted">
          Word lists that are correct for this client: brand names, service lines, product
          vocabulary. Enable the ones each canvas needs on its Words tab.
        </p>

        <h4>Provided</h4>
        <div className="jt-term-list">
          {packs.filter((pack) => !pack.custom).map((pack) => (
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

        <h4>Custom</h4>
        {packs.filter((pack) => pack.custom).length === 0 ? (
          <div className="jt-muted">No custom glossaries yet.</div>
        ) : (
          <div className="jt-term-list">
            {packs.filter((pack) => pack.custom).map((pack) => (
              <div className="jt-url-item" key={pack.id}>
                <span>
                  <strong>{pack.name}</strong>
                  {` \u2014 ${pack.wordCount} words`}
                </span>
                {isAdmin && (
                  <button
                    type="button"
                    className="jt-link-button"
                    disabled={busy}
                    onClick={() => handleDeleteGlossary(pack.id)}
                  >
                    Remove
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        <div className="jt-rename-row">
          <input
            type="text"
            placeholder="Glossary name (e.g. Service lines)"
            value={glossName}
            maxLength={60}
            onChange={(event) => setGlossName(event.target.value)}
          />
          <label className="jt-muted">
            CSV file (or paste below)
            <input type="file" accept=".csv,.txt,text/csv,text/plain" onChange={handleGlossaryFile} />
          </label>
          <button
            type="button"
            disabled={busy || !glossName.trim() || !glossText.trim()}
            onClick={handleUploadGlossary}
          >
            Add glossary
          </button>
        </div>
        <textarea
          rows={4}
          value={glossText}
          placeholder="word&#10;Montefiore&#10;paclitaxel&#10;&#10;or: word,definition"
          onChange={(event) => {
            setGlossText(event.target.value);
            setGlossReport(null);
          }}
        />
        <p className="jt-muted">
          One word per line, or a CSV with a <code>word</code> column. Single words only; 5,000
          words and 1 MB per glossary. A glossary cannot be removed while a canvas uses it.
        </p>
        {glossReport && (
          <p className="jt-muted">
            {`${glossReport.glossary ? glossReport.glossary.wordCount : 0} words added`}
            {glossReport.duplicates ? ` \u00b7 ${glossReport.duplicates} duplicates` : ''}
            {glossReport.rejected && glossReport.rejected.length > 0
              ? ` \u00b7 ${glossReport.rejected.length} rejected (row ${glossReport.rejected[0].row}: ${glossReport.rejected[0].reason})`
              : ''}
          </p>
        )}
      </section>
    </div>
  );
}
