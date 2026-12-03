import React from 'react';

/**
 * A canvas is a concept, not a form: a name, a Jira project and the pages under
 * review. Three pictures say it faster than a paragraph, and the whole thing
 * folds away after the first read.
 */

function CreateShot() {
  return (
    <svg viewBox="0 0 240 130" role="img" aria-label="A canvas being created: name, Jira project and first page.">
      <rect x="12" y="14" width="216" height="102" rx="8" fill="#ffffff" stroke="#dfe1e6" strokeWidth="2" />
      <rect x="28" y="30" width="120" height="10" rx="5" fill="#c1c7d0" />
      <rect x="28" y="52" width="184" height="22" rx="4" fill="#f4f5f7" stroke="#dfe1e6" />
      <rect x="36" y="59" width="70" height="8" rx="4" fill="#8993a4" />
      <rect x="28" y="82" width="88" height="20" rx="4" fill="#deebff" stroke="#0c66e4" strokeWidth="1.5" />
      <text x="72" y="96" textAnchor="middle" fontSize="10" fontWeight="700" fill="#0c66e4">KAN project</text>
      <rect x="126" y="82" width="86" height="20" rx="4" fill="#f4f5f7" stroke="#dfe1e6" />
      <text x="169" y="96" textAnchor="middle" fontSize="10" fill="#5e6c84">/first-page</text>
      <circle cx="204" cy="30" r="10" fill="#0c66e4" />
      <path d="M204 25 v10 M199 30 h10" stroke="#ffffff" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function ReviewShot() {
  return (
    <svg viewBox="0 0 240 130" role="img" aria-label="A pin on a page becomes a Jira ticket.">
      <rect x="8" y="18" width="132" height="96" rx="8" fill="#ffffff" stroke="#dfe1e6" strokeWidth="2" />
      <rect x="8" y="18" width="132" height="18" rx="8" fill="#f4f5f7" />
      <rect x="8" y="28" width="132" height="8" fill="#f4f5f7" />
      <rect x="20" y="46" width="70" height="7" rx="3.5" fill="#dfe1e6" />
      <rect x="20" y="60" width="104" height="7" rx="3.5" fill="#dfe1e6" />
      <rect x="20" y="74" width="56" height="7" rx="3.5" fill="#dfe1e6" />
      <path d="M104 52 v12" stroke="#0c66e4" strokeWidth="2.5" strokeLinecap="round" />
      <circle cx="104" cy="46" r="9" fill="#0c66e4" />
      <text x="104" y="50" textAnchor="middle" fontSize="10" fontWeight="700" fill="#ffffff">1</text>

      <g stroke="#8993a4" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d="M148 66 h20" />
        <path d="M162 60 l6 6 -6 6" />
      </g>

      <rect x="176" y="34" width="56" height="64" rx="6" fill="#ffffff" stroke="#dfe1e6" strokeWidth="2" />
      <rect x="176" y="34" width="56" height="16" rx="6" fill="#0747a6" />
      <text x="204" y="45" textAnchor="middle" fontSize="8" fontWeight="700" fill="#ffffff">KAN-12</text>
      <rect x="184" y="58" width="40" height="6" rx="3" fill="#dfe1e6" />
      <rect x="184" y="70" width="32" height="6" rx="3" fill="#dfe1e6" />
      <rect x="184" y="82" width="24" height="8" rx="4" fill="#e3fcef" stroke="#006644" strokeWidth="1" />
    </svg>
  );
}

function RunShot() {
  return (
    <svg viewBox="0 0 240 130" role="img" aria-label="The canvas page: tickets, guests, words and fields on tabs.">
      <rect x="12" y="14" width="216" height="102" rx="8" fill="#ffffff" stroke="#dfe1e6" strokeWidth="2" />
      <rect x="28" y="28" width="96" height="10" rx="5" fill="#c1c7d0" />

      <g fontSize="9" fontWeight="700">
        <rect x="28" y="48" width="44" height="18" rx="9" fill="#deebff" stroke="#0c66e4" strokeWidth="1.5" />
        <text x="50" y="61" textAnchor="middle" fill="#0c66e4">Pages</text>
        <rect x="78" y="48" width="44" height="18" rx="9" fill="#f4f5f7" stroke="#dfe1e6" />
        <text x="100" y="61" textAnchor="middle" fill="#5e6c84">Fields</text>
        <rect x="128" y="48" width="44" height="18" rx="9" fill="#f4f5f7" stroke="#dfe1e6" />
        <text x="150" y="61" textAnchor="middle" fill="#5e6c84">Words</text>
        <rect x="178" y="48" width="40" height="18" rx="9" fill="#f4f5f7" stroke="#dfe1e6" />
        <text x="198" y="61" textAnchor="middle" fill="#5e6c84">Access</text>
      </g>

      <rect x="28" y="78" width="184" height="24" rx="4" fill="#f4f5f7" stroke="#dfe1e6" />
      <circle cx="42" cy="90" r="7" fill="#0c66e4" />
      <path d="M42 86 v8 M38 90 h8" stroke="#ffffff" strokeWidth="1.5" strokeLinecap="round" />
      <rect x="56" y="86" width="70" height="8" rx="4" fill="#c1c7d0" />
      <rect x="160" y="83" width="44" height="14" rx="7" fill="#e3fcef" stroke="#006644" strokeWidth="1" />
      <text x="182" y="93" textAnchor="middle" fontSize="8" fontWeight="700" fill="#006644">Guest link</text>
    </svg>
  );
}

export default function CanvasTutorial({ open, onToggle, onCreate }) {
  return (
    <details className="jt-tutorial" open={open} onToggle={onToggle}>
      <summary>How to create and work with canvases</summary>
      <div className="jt-tutorial-body">
        <p className="jt-muted">
          A canvas is one review: a name, the Jira project its tickets go to, and the pages you are
          reviewing. Pins, tickets, guest reviewers and QA findings all belong to it.
        </p>

        <ol className="jt-tutorial-steps">
          <li>
            <CreateShot />
            <strong>Create it.</strong>
            <p>Name it, choose the Jira project its tickets go to, and open the first page you want reviewed.</p>
          </li>
          <li>
            <ReviewShot />
            <strong>Review it.</strong>
            <p>
              Open a page, pick the canvas in the JiraTack sidebar, and pin what needs changing. Each
              pin becomes a ticket in that project.
            </p>
          </li>
          <li>
            <RunShot />
            <strong>Run it.</strong>
            <p>
              Open the canvas for its tickets, a guest link, the QA language and words, and the fields
              every ticket is pre-filled with.
            </p>
          </li>
        </ol>

        <div className="jt-tutorial-action">
          <button type="button" className="jt-button jt-button-primary" onClick={onCreate}>
            Create a canvas
          </button>
          <span className="jt-muted">
            New to JiraTack? Add it to your browser first on <a href="#/install">Get started</a>.
          </span>
        </div>
      </div>
    </details>
  );
}
