import React, { useState } from 'react';
import { assignCanvasFolder, createCanvasFolder } from '../api';

/**
 * Move one canvas to a folder, or to a new one.
 *
 * The list view is where a reviewer notices a canvas is in the wrong place, so
 * moving belongs here rather than three clicks into the canvas page. A typed
 * name creates the folder and moves the canvas in one step; folders exist on
 * their own, so an empty one is a legitimate resting place.
 */
export default function MoveCanvasModal({ canvas, folders, onClose, onMoved }) {
  const known = Array.from(new Set([
    ...(Array.isArray(folders) ? folders : []),
    ...(canvas && canvas.folder ? [canvas.folder] : []),
  ])).sort((a, b) => a.localeCompare(b));

  const [selected, setSelected] = useState((canvas && canvas.folder) || '');
  const [newFolder, setNewFolder] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit(event) {
    event.preventDefault();
    if (!canvas) return;
    const typed = newFolder.trim();
    setBusy(true);
    setError(null);
    try {
      if (typed) {
        const created = await createCanvasFolder(typed);
        if (!created || !created.ok) {
          setError((created && created.error && created.error.message) || 'That folder could not be created.');
          return;
        }
      }
      const target = typed || selected || null;
      const result = await assignCanvasFolder(canvas.canvasKey, target);
      if (!result || !result.ok) {
        setError((result && result.error && result.error.message) || 'The canvas could not be moved.');
        return;
      }
      onMoved({ folder: target });
    } catch (e) {
      setError(e && e.message ? e.message : 'The canvas could not be moved.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="jt-modal-backdrop" onClick={onClose}>
      <form
        className="jt-modal jt-modal-small"
        onClick={(event) => event.stopPropagation()}
        onSubmit={submit}
      >
        <h2>Move canvas</h2>
        <p className="jt-muted">
          {canvas ? canvas.canvasName : ''} — choose a folder, or name a new one. Folders can be
          empty; they stay until you delete them.
        </p>

        <label className="jt-form-row">
          <span className="jt-form-label">Folder</span>
          <select
            className="jt-input"
            value={selected}
            onChange={(event) => {
              setSelected(event.target.value);
              setNewFolder('');
            }}
          >
            <option value="">No folder</option>
            {known.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>
        </label>

        <label className="jt-form-row">
          <span className="jt-form-label">Or a new folder</span>
          <input
            className="jt-input"
            type="text"
            value={newFolder}
            maxLength={60}
            placeholder="New folder name"
            onChange={(event) => setNewFolder(event.target.value)}
          />
        </label>

        {error && <div className="jt-banner jt-banner-error">{error}</div>}

        <div className="jt-modal-actions">
          <button type="submit" className="jt-button jt-button-primary" disabled={busy}>
            {busy ? 'Moving…' : 'Move'}
          </button>
          <button type="button" className="jt-button" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
