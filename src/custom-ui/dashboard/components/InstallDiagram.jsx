import React from 'react';

/**
 * What JiraTack does, in one strip: a pin on the page becomes a ticket, and the
 * ticket is what the team already works from.
 *
 * Inline SVG on purpose: it inherits the palette, costs no request, and has a
 * text alternative for screen readers.
 */
export default function InstallDiagram() {
  return (
    <svg
      className="jt-diagram"
      viewBox="0 0 880 190"
      role="img"
      aria-label="A pin on a web page becomes a Jira ticket with a screenshot of the page, which appears on the team's board."
    >
      <title>A pin on a page becomes a Jira ticket, then a card on the board</title>

      {/* 1. The page */}
      <g>
        <rect x="8" y="26" width="248" height="138" rx="10" fill="#ffffff" stroke="#dfe1e6" strokeWidth="2" />
        <rect x="8" y="26" width="248" height="30" rx="10" fill="#f4f5f7" />
        <rect x="8" y="42" width="248" height="14" fill="#f4f5f7" />
        <circle cx="26" cy="41" r="4" fill="#c1c7d0" />
        <circle cx="40" cy="41" r="4" fill="#c1c7d0" />
        <circle cx="54" cy="41" r="4" fill="#c1c7d0" />

        <rect x="28" y="72" width="150" height="10" rx="5" fill="#dfe1e6" />
        <rect x="28" y="90" width="196" height="10" rx="5" fill="#dfe1e6" />
        <rect x="28" y="108" width="120" height="10" rx="5" fill="#dfe1e6" />
        <rect x="28" y="132" width="88" height="18" rx="9" fill="#deebff" stroke="#0c66e4" strokeWidth="2" />

        {/* the pin */}
        <path d="M196 82 l0 18" stroke="#0c66e4" strokeWidth="3" strokeLinecap="round" />
        <circle cx="196" cy="70" r="14" fill="#0c66e4" />
        <text x="196" y="75" textAnchor="middle" fontSize="14" fontWeight="700" fill="#ffffff">1</text>

        <text x="132" y="183" textAnchor="middle" fontSize="13" fill="#44546f">A pin on the page</text>
      </g>

      {/* arrow */}
      <g stroke="#8993a4" strokeWidth="2.5" fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d="M268 95 h56" />
        <path d="M314 85 l12 10 -12 10" />
      </g>

      {/* 2. The ticket */}
      <g>
        <rect x="336" y="26" width="216" height="138" rx="10" fill="#ffffff" stroke="#dfe1e6" strokeWidth="2" />
        <rect x="336" y="26" width="216" height="36" rx="10" fill="#0747a6" />
        <rect x="336" y="48" width="216" height="14" fill="#0747a6" />
        <text x="352" y="50" fontSize="13" fontWeight="700" fill="#ffffff">KAN-123</text>

        <rect x="352" y="74" width="120" height="10" rx="5" fill="#dfe1e6" />
        <rect x="352" y="92" width="184" height="10" rx="5" fill="#dfe1e6" />
        <rect x="352" y="110" width="152" height="10" rx="5" fill="#dfe1e6" />
        <rect x="352" y="132" width="56" height="18" rx="4" fill="#e3fcef" stroke="#006644" strokeWidth="1.5" />
        <text x="380" y="145" textAnchor="middle" fontSize="11" fontWeight="700" fill="#006644">To Do</text>

        <text x="444" y="183" textAnchor="middle" fontSize="13" fill="#44546f">A ticket with the evidence</text>
      </g>

      {/* arrow */}
      <g stroke="#8993a4" strokeWidth="2.5" fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d="M564 95 h56" />
        <path d="M610 85 l12 10 -12 10" />
      </g>

      {/* 3. The board */}
      <g>
        <rect x="632" y="26" width="240" height="138" rx="10" fill="#f4f5f7" stroke="#dfe1e6" strokeWidth="2" />
        <rect x="650" y="42" width="62" height="10" rx="5" fill="#c1c7d0" />
        <rect x="732" y="42" width="62" height="10" rx="5" fill="#c1c7d0" />
        <rect x="814" y="42" width="42" height="10" rx="5" fill="#c1c7d0" />

        <rect x="650" y="62" width="62" height="44" rx="6" fill="#ffffff" stroke="#dfe1e6" />
        <rect x="732" y="62" width="62" height="44" rx="6" fill="#deebff" stroke="#0c66e4" strokeWidth="2" />
        <rect x="740" y="70" width="44" height="6" rx="3" fill="#0c66e4" />
        <rect x="740" y="82" width="36" height="6" rx="3" fill="#0c66e4" opacity="0.55" />
        <rect x="650" y="114" width="62" height="34" rx="6" fill="#ffffff" stroke="#dfe1e6" />

        <text x="752" y="183" textAnchor="middle" fontSize="13" fill="#44546f">On the team&apos;s board</text>
      </g>
    </svg>
  );
}
