import { textToAdf } from '../shared/adfText.js';

function headerNode(guest) {
  const text = guest && guest.name ? `[JiraTack Guest: ${guest.name}]` : '[JiraTack]';
  return {
    type: 'paragraph',
    content: [{ type: 'text', text, marks: [{ type: 'strong' }] }],
  };
}

/**
 * One line naming the environment the pin was dropped in (D51). The viewport is
 * the one captured at pin time, not the one in use when someone reads the
 * ticket.
 */
function captureNode(capture) {
  if (!capture) return null;
  const viewport = capture.viewport || null;
  const environment = capture.environment || null;
  const parts = [];

  if (viewport && viewport.width && viewport.height) {
    const ratio = Number(viewport.devicePixelRatio) || 1;
    const suffix = ratio !== 1 ? ` @ ${ratio}\u00d7` : '';
    parts.push(`Viewport ${viewport.width} \u00d7 ${viewport.height}${suffix}`);
  }
  if (environment && (environment.browser || environment.os)) {
    const browser = environment.browser || 'browser';
    parts.push(environment.os ? `${browser} on ${environment.os}` : browser);
  }
  if (parts.length === 0) return null;

  return {
    type: 'paragraph',
    content: [{ type: 'text', text: parts.join(' \u00b7 ') }],
  };
}

function linkNode(url) {
  return {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Page: ' },
      { type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] },
    ],
  };
}

/**
 * One "Label: value" line for a canvas auxiliary field (D41). A bare URL gets a
 * link mark so it is clickable, everything else stays literal text.
 */
function extraNode(label, value) {
  const content = [{ type: 'text', text: `${label}: `, marks: [{ type: 'strong' }] }];
  if (/^https?:\/\/\S+$/i.test(value)) {
    content.push({ type: 'text', text: value, marks: [{ type: 'link', attrs: { href: value } }] });
  } else {
    content.push({ type: 'text', text: value });
  }
  return { type: 'paragraph', content };
}

/**
 * Human-readable description:
 *   [JiraTack Guest: Name]  (or [JiraTack])
 *   <user text>
 *   <canvas auxiliary fields, D41>
 *   <optional console output code block>
 *   <capture context line, D51>
 *   Page: <link>
 */
export function buildIssueDescription({ guest, bodyAdf, bodyText, consoleLog, pageUrl, extras, capture }) {
  const content = [headerNode(guest)];

  let body = [];
  if (bodyAdf && Array.isArray(bodyAdf.content)) {
    body = bodyAdf.content;
  } else if (typeof bodyText === 'string') {
    body = textToAdf(bodyText).content;
  }
  content.push(...body);

  (Array.isArray(extras) ? extras : []).forEach((extra) => {
    if (!extra || !extra.label || !extra.value) return;
    content.push(extraNode(extra.label, extra.value));
  });

  if (typeof consoleLog === 'string' && consoleLog.length > 0) {
    content.push(
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'Console output:', marks: [{ type: 'strong' }] }],
      },
      { type: 'codeBlock', attrs: {}, content: [{ type: 'text', text: consoleLog }] },
    );
  }

  const context = captureNode(capture);
  if (context) content.push(context);

  if (typeof pageUrl === 'string' && pageUrl.length > 0) {
    content.push(linkNode(pageUrl));
  }

  return { type: 'doc', version: 1, content };
}
