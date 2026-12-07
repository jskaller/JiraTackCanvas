import React from 'react';

/**
 * A folder glyph for the canvas rail: open when that folder is selected,
 * closed otherwise. Inline SVG so it inherits the row's colour and needs no
 * asset or icon package.
 */
export default function FolderIcon({ open = false }) {
  return (
    <svg
      className="jt-folder-icon"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {open ? (
        <>
          <path d="M2.5 4.5c0-.55.45-1 1-1h2.35L7.3 5h5.7c.55 0 1 .45 1 1v1.05" />
          <path d="M2.5 4.5v6.55c0 .55.45 1 1 1h8.9c.45 0 .85-.3.97-.73l.93-3.5c.16-.6-.3-1.18-.92-1.18H3.5" />
        </>
      ) : (
        <path d="M2.5 4.5c0-.55.45-1 1-1h2.35L7.3 5h5.7c.55 0 1 .45 1 1v5.05c0 .55-.45 1-1 1H3.5c-.55 0-1-.45-1-1V4.5Z" />
      )}
    </svg>
  );
}
