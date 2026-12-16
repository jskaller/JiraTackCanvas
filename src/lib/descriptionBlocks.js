import { textToAdf } from '../shared/adfText.js';
import { sanitiseBodyAdf } from './issueDescription.js';

function nodeText(node) {
  if (!node || !Array.isArray(node.content)) return '';
  for (const child of node.content) {
    if (child && child.type === 'text' && typeof child.text === 'string') return child.text;
    if (child && child.type === 'hardBreak') return '';
  }
  return '';
}

function isHeaderNode(node) {
  return Boolean(node)
    && node.type === 'paragraph'
    && nodeText(node).startsWith('[JiraTack');
}

function isPageFooterNode(node) {
  if (!node || node.type !== 'paragraph' || !Array.isArray(node.content)) return false;
  const first = node.content.find((child) => child && child.type === 'text');
  return Boolean(first) && String(first.text).startsWith('Page:');
}

function isConsoleHeaderNode(node) {
  return Boolean(node)
    && node.type === 'paragraph'
    && nodeText(node).trim() === 'Console output:';
}

/**
 * The capture line D51 writes: `Viewport 1440 × 900 @ 2×`, `<browser> on <os>`,
 * both joined with ` · `, or (no OS known) a bare browser name. Server-owned,
 * like the console block. The patterns mirror `captureNode`'s vocabulary so an
 * ordinary sentence is not mistaken for it.
 */
const CAPTURE_VIEW = 'Viewport \\d+ \u00d7 \\d+(?: @ [0-9.]+\u00d7)?';
const CAPTURE_ENV = '(?:Chrome|Firefox|Safari|Edge|Unknown)(?: on (?:Windows|Android|iOS|macOS|Linux|Unknown))?';
// Both parts use the closed vocabulary: the old trailing `· .*` swallowed any
// body paragraph that began with a browser name and a separator (RC-2).
const CAPTURE_TEXT = new RegExp(`^(?:${CAPTURE_VIEW}(?: \\u00b7 ${CAPTURE_ENV})?|${CAPTURE_ENV})$`);

function isCaptureNode(node) {
  if (!node || node.type !== 'paragraph' || !Array.isArray(node.content)) return false;
  return CAPTURE_TEXT.test(nodeText(node));
}

/**
 * Where a console block starts at the tail of `content`, after any capture line
 * has been peeled. The description order is console then capture then footer
 * (CONTRACTS §8.4), so the block is never simply "the last node".
 */
function findConsole(content, truncatedNote) {
  const last = content.length - 1;
  const isCode = (node) => Boolean(node) && node.type === 'codeBlock';
  if (last >= 1 && isConsoleHeaderNode(content[last - 1]) && isCode(content[last])) {
    return last - 1;
  }
  if (last >= 2 && isConsoleHeaderNode(content[last - 2]) && isCode(content[last - 1])
    && truncatedNote(content[last])) {
    return last - 2;
  }
  return -1;
}

/**
 * Splits a JiraTack description into server-owned blocks (header, optional
 * console output and capture line, page footer) and the user-authored body.
 */
export function splitDescription(description) {
  const content = description && Array.isArray(description.content)
    ? description.content.slice()
    : [];

  const header = content.length > 0 && isHeaderNode(content[0]) ? content.shift() : null;
  const footer = content.length > 0 && isPageFooterNode(content[content.length - 1])
    ? content.pop()
    : null;

  // A clipped console log carries a truncation note after the code block
  // (CONTRACTS §8.5). It belongs to the console block: without this, editing the
  // description would drop the log.
  const truncatedNote = (node) => Boolean(node)
    && node.type === 'paragraph'
    && nodeText(node).startsWith('[JiraTack] The console output was truncated');

  // The capture line is server-owned in every description that has one, with
  // or without a console block, so it is peeled before the console is located.
  const capture = content.length > 0 && isCaptureNode(content[content.length - 1])
    ? content.pop()
    : null;

  const consoleStart = findConsole(content, truncatedNote);
  const consoleNodes = consoleStart >= 0 ? content.splice(consoleStart) : [];

  return { header, body: content, console: consoleNodes, capture, footer };
}

export function mergeDescription(descriptionText, split) {
  // The update path writes this body too, so it gets the create path's node,
  // depth and inline budgets as well as its character ceiling (M-3).
  const rebuilt = sanitiseBodyAdf(textToAdf(descriptionText));
  const body = rebuilt ? rebuilt.content : [];
  const content = [];
  if (split.header) content.push(split.header);
  content.push(...body);
  content.push(...split.console);
  if (split.capture) content.push(split.capture);
  if (split.footer) content.push(split.footer);
  return { type: 'doc', version: 1, content };
}
