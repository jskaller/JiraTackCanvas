/**
 * Score a Hunspell pair against the lists that matter for the QA pack.
 *
 * The base list is not a general spelling benchmark: a QA tool's failure modes
 * are different. Accepting a typo is worse than flagging a rare valid word,
 * because the ticket it produces is wrong. So a candidate has to clear four
 * lists, and any candidate that accepts a listed typo is disqualified.
 *
 *   node scripts/lexicon-score.mjs <dir> [<dir> ...]
 *
 * Each directory holds an `.aff`/`.dic` pair (any names, matched by stem).
 * Nothing here ships; it exists to make the choice of dictionary data
 * evidence-based rather than anecdotal.
 */

import fs from 'node:fs';
import path from 'node:path';
import nspell from 'nspell';

const GENERAL = `
the quick brown fox jumps over lazy dog because people thought something
happened between different important government information development
community university experience understand available environment relationship
particularly necessary
`.trim().split(/\s+/);

// Modern business, product and clinical vocabulary. These were reported from
// real pages; the base dictionary does not contain all of them.
const MODERN = `
transformative scalable onboarding roadmap telehealth observability orthopaedic
subspecialty arthroplasty intraoperative perioperative postoperative preoperative
prioritise optimise personalisation personalization monetisation monetization
deployable containerisation signup signups upskill reskill omnichannel hyperlocal
healthcare multidisciplinary stakeholders deliverables actionable analytics dashboard
dashboards checkout paywall workflow workflows migration migrations latency throughput
insight insights reusable testable maintainable observable prioritise
`.trim().split(/\s+/);

// Must stay unknown. A QA gate that accepts these is worse than useless.
const TYPOS = `
recieve accomodation seperately teh wrod sentense physcians definately occured untill
adress beleive buisness calender concious definately embarass environmnet existance
foriegn goverment gaurd happend hieght immediatly independant knowlege liason
maintainance neccessary noticable occassion occurence posession prefered priviledge
publically recieved refered relevent rythm seperate succesful tommorow truely
unforseen wierd writting
`.trim().split(/\s+/);

const NAMES = `
Follett Hertzberg Louka Rienzi Depardieu Philippe Wever
`.trim().split(/\s+/);

function readPair(dir) {
  const files = fs.readdirSync(dir);
  const aff = files.find((name) => name.endsWith('.aff'));
  const dic = files.find((name) => name.endsWith('.dic') && !name.includes('supplement'));
  const supplement = files.find((name) => name.endsWith('supplement.dic'));
  if (!aff || !dic) throw new Error(`${dir}: expected one .aff and one .dic`);
  const bytes = fs.statSync(path.join(dir, aff)).size + fs.statSync(path.join(dir, dic)).size
    + (supplement ? fs.statSync(path.join(dir, supplement)).size : 0);
  return {
    aff: fs.readFileSync(path.join(dir, aff), 'utf8'),
    dic: fs.readFileSync(path.join(dir, dic), 'utf8'),
    supplement: supplement ? fs.readFileSync(path.join(dir, supplement), 'utf8') : null,
    bytes,
    label: `${path.basename(dir)} (${supplement ? 'base + supplement' : dic})`,
  };
}

function score(dir) {
  const pair = readPair(dir);
  const started = Date.now();
  const spell = nspell(pair.aff, pair.dic);
  // A supplement is a personal dictionary: plain words, no flags. `dictionary()`
  // shares the affix but (nspell 2.1.5) makes every word correct once called,
  // so it must not be used here.
  if (pair.supplement) spell.personal(pair.supplement);
  const parseMs = Date.now() - started;
  const unknown = (list) => list.filter((word) => !spell.correct(word));

  const generalMissed = unknown(GENERAL);
  const modernMissed = unknown(MODERN);
  const typosAccepted = TYPOS.filter((word) => spell.correct(word));
  const namesAccepted = NAMES.filter((word) => spell.correct(word));

  return {
    label: pair.label,
    bytes: pair.bytes,
    parseMs,
    general: GENERAL.length - generalMissed.length,
    generalTotal: GENERAL.length,
    generalMissed,
    modern: MODERN.length - modernMissed.length,
    modernTotal: MODERN.length,
    modernMissed,
    typos: TYPOS.length - typosAccepted.length,
    typosTotal: TYPOS.length,
    typosAccepted,
    namesAccepted,
  };
}

const dirs = process.argv.slice(2);
if (dirs.length === 0) {
  console.error('usage: node scripts/lexicon-score.mjs <directory> [...]');
  process.exit(2);
}

const rows = dirs.map((dir) => {
  try {
    return score(dir);
  } catch (e) {
    return { label: dir, error: String(e && e.message ? e.message : e) };
  }
});

for (const row of rows) {
  if (row.error) {
    console.log(`${row.label}: ERROR ${row.error}`);
    continue;
  }
  console.log(`\n${row.label}`);
  console.log(`  size        ${(row.bytes / 1024).toFixed(0)} KB   parse ${row.parseMs} ms`);
  console.log(`  general     ${row.general}/${row.generalTotal}${row.generalMissed.length ? `  MISSING: ${row.generalMissed.join(', ')}` : ''}`);
  console.log(`  modern      ${row.modern}/${row.modernTotal}${row.modernMissed.length ? `  missing: ${row.modernMissed.join(', ')}` : ''}`);
  console.log(`  typos kept  ${row.typos}/${row.typosTotal}${row.typosAccepted.length ? `  ACCEPTED: ${row.typosAccepted.join(', ')}` : ''}`);
  if (row.namesAccepted.length) console.log(`  names       accepted: ${row.namesAccepted.join(', ')}`);
}

// The decision rule, stated in code so a future candidate is judged the same.
const qualified = rows.filter((row) => !row.error
  && row.generalMissed.length === 0
  && row.typosAccepted.length === 0);
console.log('\nQualified (general complete, no listed typo accepted):');
console.log(qualified.length === 0
  ? '  none'
  : qualified
    .sort((a, b) => b.modern - a.modern)
    .map((row) => `  ${row.label}: ${row.modern}/${row.modernTotal} modern`)
    .join('\n'));
