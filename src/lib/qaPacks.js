/**
 * Sector packs: word lists a canvas can switch on.
 *
 * **These two are samples.** They exist to prove the pipeline — catalogue,
 * per-canvas enablement, delivery, pre-check — not to ship as a medical or
 * legal dictionary. The metadata says so, the canvas page says so, and a real
 * pack needs a licensed source and a version of its own before release.
 *
 * A pack is data, not code: MV3 forbids fetching code at runtime, but a word
 * list is served as JSON and cached like any other payload.
 */

const MEDICAL = [
  'adjuvant', 'anaemia', 'anemia', 'antineoplastic', 'arthralgia', 'carcinoma',
  'chemotherapeutic', 'cisplatin', 'carboplatin', 'docetaxel', 'dyspnoea', 'dyspnea',
  'haematology', 'hematology', 'immunotherapy', 'interventional', 'lymphocyte',
  'lymphocytes', 'metastasis', 'metastatic', 'myeloma', 'neoadjuvant', 'neutropenia',
  'oncology', 'oncologist', 'paclitaxel', 'pulmonologist', 'pulmonology',
  'radiotherapy', 't-cell', 't-cells', 'taxol', 'thrombocytopenia', 'tumour', 'tumor',
];

const LEGAL = [
  'affidavit', 'appellant', 'arbitration', 'assignee', 'assignor', 'covenant',
  'covenants', 'claimant', 'estoppel', 'force', 'hereafter', 'hereby', 'herein',
  'hereinafter', 'hereof', 'hereto', 'hereunder', 'indemnity', 'indemnities',
  'jurisdiction', 'notwithstanding', 'nullity', 'respondent', 'severability',
  'thereafter', 'thereby', 'therein', 'thereof', 'thereto', 'thereunder',
  'tort', 'tortious', 'warranties', 'warranty', 'whereas', 'whereby', 'wherein',
];

const CATALOGUE = [
  {
    id: 'medical',
    name: 'Medical',
    sector: 'Healthcare',
    description: 'Clinical and pharmaceutical terminology.',
    language: 'en',
    version: 1,
    licence: 'Sample list, internal only',
    sample: true,
    words: MEDICAL,
  },
  {
    id: 'legal',
    name: 'Legal',
    sector: 'Professional services',
    description: 'Contract and litigation terminology.',
    language: 'en',
    version: 1,
    licence: 'Sample list, internal only',
    sample: true,
    words: LEGAL,
  },
];

/** What the canvas page and the extension are allowed to see. */
export function listPacks() {
  return CATALOGUE.map(({ words, ...meta }) => ({
    ...meta,
    wordCount: words.length,
  }));
}

export function packWords(id) {
  const pack = CATALOGUE.find((item) => item.id === id);
  if (!pack) return null;
  return { id: pack.id, name: pack.name, version: pack.version, words: pack.words.slice() };
}

/** Only ids that exist survive; a deleted pack must not keep suppressing words. */
export function resolvePackIds(ids) {
  const known = new Set(CATALOGUE.map((pack) => pack.id));
  return (Array.isArray(ids) ? ids : []).filter((id) => known.has(id));
}
