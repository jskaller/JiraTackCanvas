import React, { useEffect, useState } from 'react';
import {
  getQaSettings,
  addQaTerm,
  removeQaTerm,
  importQaTerms,
  beginQaLanguage,
  uploadQaLanguageChunk,
  finishQaLanguage,
  deleteCanvasQaLanguage,
  uploadQaGlossary,
  deleteQaGlossary,
} from '../api';
import { LANGUAGE_CODES, codeForName } from '../../../shared/languages.js';
import { validateLanguagePair } from '../../../lib/languageValidate.js';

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
  const [langCode, setLangCode] = useState('');
  const [langLicence, setLangLicence] = useState('');
  const [langAff, setLangAff] = useState('');
  const [langDic, setLangDic] = useState('');
  // The files as bytes, so the pair can be decoded with the encoding the .aff
  // declares rather than assumed UTF-8. Kept as a ref-like state object.
  const [langBytes, setLangBytes] = useState({ aff: null, dic: null });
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
      const bytes = await file.arrayBuffer();
      const next = { ...langBytes, [kind]: bytes };
      const decoded = decodePair(next, langAff, langDic);
      setLangBytes(next);
      setLangAff(decoded.aff);
      setLangDic(decoded.dic);
      setNote(`Read ${file.name} (${Math.round(file.size / 1024)} KB)${decoded.encoding && decoded.encoding !== 'utf-8' ? `, ${decoded.encoding.toUpperCase()} decoded as text` : ''}.`);
    } catch (e) {
      setError('That file could not be read.');
    }
  }

  async function handleUploadLanguage() {
    if (!langName.trim() || !langAff || !langDic) {
      setError('A name and both files are required.');
      return;
    }
    // A dictionary is megabytes; sending it in one resolver call exceeded the
    // function timeout. It goes up in pieces, then the server assembles it.
    const CHUNK = 180000;
    const pieces = [];
    for (const [kind, text] of [['aff', langAff], ['dic', langDic]]) {
      let index = 0;
      for (let at = 0; at < text.length; at += CHUNK) {
        pieces.push({ kind, index, text: text.slice(at, at + CHUNK) });
        index += 1;
      }
    }

    setBusy(true);
    setError(null);
    try {
      // The code decides which dictionary a page is checked with, so it is
      // checked before anything is parsed or uploaded.
      const code = langCode.trim().toLowerCase();
      if (!/^[a-z]{2,3}$/.test(code)) {
        setError('A two- or three-letter language code is required (e.g. fr).');
        setBusy(false);
        return;
      }

      // Parse here, in the browser, with the same nspell build the checker
      // uses. The server cannot do it inside a resolver call without timing
      // out, and a file that does not load should fail before anything moves.
      // The code is passed through so a mislabelled pair is refused now rather
      // than showing English suggestions on a French page later.
      setNote('Checking the dictionary in this browser\u2026');
      await new Promise((resolve) => window.setTimeout(resolve, 30));
      const check = validateLanguagePair(langAff, langDic, { code });
      if (!check.ok) {
        setError(`That pair does not load as a dictionary: ${check.reason}.`);
        setBusy(false);
        return;
      }
      const begun = await beginQaLanguage(langName.trim(), code, langLicence.trim());
      if (!begun || !begun.ok || !begun.data) {
        setError(messageOf(begun, 'The upload could not be started.'));
        setBusy(false);
        return;
      }
      const id = begun.data.id;
      for (let index = 0; index < pieces.length; index += 1) {
        const piece = pieces[index];
        setNote(`Uploading ${index + 1} of ${pieces.length}\u2026`);
        const sent = await uploadQaLanguageChunk(id, piece.kind, piece.index, piece.text);
        if (!sent || !sent.ok) {
          setError(messageOf(sent, 'The upload stopped part-way.'));
          setBusy(false);
          return;
        }
      }
      setNote('Checking the dictionary\u2026');
      const finished = await finishQaLanguage(id);
      if (finished && finished.ok) {
        setLangName('');
        setLangCode('');
        setLangLicence('');
        setLangAff('');
        setLangDic('');
        setNote('Language added. It is available to every canvas.');
        await load();
      } else {
        setError(messageOf(finished, 'That dictionary could not be validated.'));
      }
    } catch (e) {
      setError(e && e.message ? e.message : 'That dictionary could not be added.');
    }
    setBusy(false);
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
                  {[language.id, `v${language.version}`, language.bytes ? `${Math.round(language.bytes / 1024)} KB` : '', language.uploadedBy || '']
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
                placeholder="Code (e.g. fr)"
                value={langCode}
                maxLength={3}
                list="qa-language-codes"
                onChange={(event) => setLangCode(event.target.value)}
                onBlur={() => {
                  if (!langCode.trim() && langName.trim()) setLangCode(codeForName(langName));
                }}
              />
              <datalist id="qa-language-codes">
                {LANGUAGE_CODES.map(([code, label]) => (
                  <option key={code} value={code}>{label}</option>
                ))}
              </datalist>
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
              The <strong>code</strong> is the two-letter ISO 639-1 code a page&apos;s
              <code>lang</code> attribute uses — <code>fr</code>, not <code>fr-CA</code>; regional
              variants fall back to the base. A pack added as <code>fr</code> needs no canvas
              configuration. The pair is parsed in
              this browser before it is uploaded; a file that does not load is refused. A language
              cannot be removed while a canvas uses it.
            </p>
          </>
        ) : (
          <p className="jt-muted">Only a Jira admin can add or remove a language.</p>
        )}
      </section>

      <section className="jt-section">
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
                <button
                  type="button"
                  className="jt-link-button"
                  disabled={busy}
                  onClick={() => handleDeleteGlossary(pack.id)}
                >
                  Remove
                </button>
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
