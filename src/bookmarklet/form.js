function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Could not read the file.'));
    reader.readAsDataURL(file);
  });
}

import {
  createIssue,
  getIssueTypes,
  getPriorities,
  searchUsers,
  uploadScreenshot,
  uploadAttachment,
  getAttachmentLimits,
} from './api.js';
import { createTextPreview } from './textPreview.js';
import {
  MAX_ATTACHMENTS_PER_TICKET,
  MAX_UPLOAD_BASE64_CHARS,
  MAX_UPLOAD_BYTES,
} from '../shared/attachmentLimits.js';
import { remainingSlots, takeNewFiles, clampFilesForRecording } from '../shared/evidenceSlots.js';
import { openTextPopover } from './capturePopover.js';
import { supportsTabRecording, recordCurrentTab } from './recording.js';
import { thumbnailFromDataUrl } from './screenshot.js';
import { serializeToAdf } from '../shared/adfSerializer.js';
import { normalizeUrl, stripDeepLinkParams } from '../shared/urlNormalize.js';
import { submitSignature } from '../shared/submitSig.js';
import { formatConsoleLog } from './consoleProxy.js';
import { jlog } from './jlog.js';

const PARENT_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function descriptionToAdf(text) {
  if (typeof text !== 'string' || text.trim().length === 0) return null;
  const content = text.split('\n').map((line) => {
    if (line.length === 0) return { type: 'paragraph' };
    return { type: 'paragraph', content: [{ type: 'text', text: line }] };
  });
  return serializeToAdf({ type: 'doc', content });
}

export function renderTicketForm(container, options) {
  const {
    config,
    session,
    capture,
    onCancel,
    onCreated,
    onStartSave,
    onSaveFailed,
    defaultProject,
    defaultAssignee,
    defaultIssueTypeId,
    defaultIssueTypeName,
    defaultPriorityId,
    defaultParentKey,
    capturePopoverHost,
  } = options;
  const isGuest = Boolean(session && session.scope === 'guest_create');
  const guestNameInput = isGuest ? textInput('Your name', (session && session.guestName) || '') : null;
  const guestEmailInput = isGuest ? textInput('you@example.com', (session && session.guestEmail) || '') : null;
  if (guestNameInput) {
    guestNameInput.disabled = true;
    guestNameInput.title = 'Set by the person who invited you.';
  }
  if (guestEmailInput) {
    guestEmailInput.disabled = true;
    guestEmailInput.title = 'Set by the person who invited you.';
  }
  let screenshotDataUrl = options.screenshotDataUrl || null;
  let screenshotFailed = Boolean(options.screenshotFailed);
  // A capture that existed but whose chunked upload failed still expects a
  // screenshot on the ticket: the create call says so and the envelope can
  // warn instead of dropping it silently (D61).
  let screenshotUploadFailed = false;
  // Files/recording whose upload failed before an id existed: the ticket can
  // still be created, and the create call carries this count so the envelope
  // can return `attachment-failed` instead of silently dropping the evidence
  // (S6-02).
  let failedAttachmentUploads = 0;
  let submitting = false;
  let destroyed = false;
  const pageUrl = normalizeUrl(stripDeepLinkParams(window.location.href));

  const textSelection = options.textSelection || null;
  const textPreview = options.textPreview || createTextPreview();
  const onPreviewChange = typeof options.onPreviewChange === 'function'
    ? options.onPreviewChange
    : null;
  let textChangeState = options.textChange
    ? { original: String(options.textChange.original || ''), suggested: String(options.textChange.suggested || '') }
    : null;
  let textComposer = null;
  let textChangeRow = null;

  container.textContent = '';

  const form = el('form', 'jiratack-form');

  function field(labelText, control) {
    // An implicit <label> keeps the field accessible without inventing ids for
    // every control, and still lets the label wrap a typeahead div.
    const wrap = el('label', 'jiratack-field');
    wrap.appendChild(el('span', 'jiratack-field-label', labelText));
    wrap.appendChild(control);
    return wrap;
  }

  function textInput(placeholder, value) {
    const input = el('input', 'jiratack-input');
    input.type = 'text';
    input.placeholder = placeholder || '';
    input.value = value || '';
    return input;
  }

  function sectionHead(title, hint) {
    const head = el('div', 'jiratack-section-head');
    head.appendChild(el('span', 'jiratack-section-title', title));
    if (hint) head.appendChild(el('span', 'jiratack-section-hint', hint));
    return head;
  }


  const permitted = Array.isArray(session.permittedProjects) ? session.permittedProjects : [];
  const openMode = session.permittedProjects === '*';

  const resolvedDefaultProject = defaultProject || (permitted.length > 0 ? permitted[0] : '');
  const resolvedDefaultIssueTypeId = defaultIssueTypeId || null;
  const resolvedDefaultIssueTypeName = defaultIssueTypeName || null;
  const resolvedDefaultPriorityId = defaultPriorityId || null;

  let projectSelect = null;
  let projectInput = null;

  if (!openMode && permitted.length > 0) {
    projectSelect = el('select', 'jiratack-input jiratack-select');
    projectSelect.id = 'jiratack-project';
    const placeholder = el('option', null, 'Select project');
    placeholder.value = '';
    projectSelect.appendChild(placeholder);
    permitted.forEach((key) => {
      const option = el('option', null, key);
      option.value = key;
      projectSelect.appendChild(option);
    });

    const preferredProject = resolvedDefaultProject && permitted.includes(resolvedDefaultProject)
      ? resolvedDefaultProject
      : (permitted.length === 1 ? permitted[0] : '');
    if (preferredProject) projectSelect.value = preferredProject;
  } else {
    projectInput = textInput('e.g. MM', resolvedDefaultProject || '');
    projectInput.id = 'jiratack-project';
  }

  function getProjectKey() {
    if (projectSelect) return projectSelect.value.trim().toUpperCase();
    return projectInput ? projectInput.value.trim().toUpperCase() : '';
  }

  const issueTypeSelect = el('select', 'jiratack-input jiratack-select');
  issueTypeSelect.id = 'jiratack-issue-type';
  issueTypeSelect.disabled = true;
  const initialTypeOption = el('option', null, 'Select a project first');
  initialTypeOption.value = '';
  issueTypeSelect.appendChild(initialTypeOption);

  const prioritySelect = el('select', 'jiratack-input jiratack-select');
  prioritySelect.id = 'jiratack-priority';
  const noPriority = el('option', null, 'No priority');
  noPriority.value = '';
  prioritySelect.appendChild(noPriority);

  const summaryInput = textInput('Pin Summary', options.initialSummary || '');
  summaryInput.id = 'jiratack-summary';
  summaryInput.className = 'jiratack-input jiratack-input-primary';
  summaryInput.maxLength = 215;
  summaryInput.setAttribute('aria-required', 'true');

  const descriptionInput = el('textarea', 'jiratack-textarea jiratack-textarea-primary');
  descriptionInput.id = 'jiratack-description';
  descriptionInput.rows = 5;
  descriptionInput.placeholder = 'Detailed Description';
  descriptionInput.value = options.initialDescription || '';

  const summaryCounter = el('span', 'jiratack-counter', '0/215');
  const summaryHead = el('div', 'jiratack-field-head');
  const summaryLabel = el('label', 'jiratack-field-label', 'Summary');
  summaryLabel.htmlFor = 'jiratack-summary';
  summaryHead.appendChild(summaryLabel);
  const requiredMark = el('span', 'jiratack-required', '*');
  requiredMark.setAttribute('aria-hidden', 'true');
  summaryHead.appendChild(requiredMark);
  summaryHead.appendChild(summaryCounter);

  const summaryError = el('div', 'jiratack-field-error');
  summaryError.style.display = 'none';

  const summaryField = el('div', 'jiratack-field jiratack-field-primary');
  summaryField.appendChild(summaryHead);
  summaryField.appendChild(summaryInput);
  summaryField.appendChild(summaryError);

  const descriptionHead = el('div', 'jiratack-field-head');
  const descriptionLabel = el('label', 'jiratack-field-label', 'Description');
  descriptionLabel.htmlFor = 'jiratack-description';
  descriptionHead.appendChild(descriptionLabel);
  descriptionHead.appendChild(el('span', 'jiratack-optional', 'Optional'));

  const descriptionField = el('div', 'jiratack-field jiratack-field-primary');
  descriptionField.appendChild(descriptionHead);
  descriptionField.appendChild(descriptionInput);

  const assigneeWrap = el('div', 'jiratack-field jiratack-field-assignee');
  // The card title is the section; the field labels line Assignee and Priority
  // up when they share a row.
  assigneeWrap.appendChild(el('span', 'jiratack-field-label', isGuest ? 'Licensed user' : 'Assignee'));
  const typeahead = el('div', 'jiratack-typeahead');
  const assigneeInput = textInput('Search by name', '');
  assigneeInput.id = 'jiratack-assignee';
  assigneeInput.setAttribute('aria-label', isGuest ? 'Assign to a licensed user' : 'Assignee');
  const typeaheadResults = el('div', 'jiratack-typeahead-results');
  typeaheadResults.style.display = 'none';
  typeahead.appendChild(assigneeInput);
  typeahead.appendChild(typeaheadResults);
  assigneeWrap.appendChild(typeahead);

  // The reporter is always the authenticated user; a disabled input took a full
  // row for information the reviewer cannot change.
  const reporterLine = el('div', 'jiratack-form-meta');
  reporterLine.textContent = `Reporting as ${session.displayName || 'the current user'}`;
  reporterLine.title = 'The reporter is the authenticated Jira user.';

  const topBar = el('div', 'jiratack-form-top');
  topBar.appendChild(el('span', 'jiratack-form-title', 'New ticket'));
  const topCancelButton = el('button', 'jiratack-form-cancel', 'Cancel');
  topCancelButton.type = 'button';
  topCancelButton.title = 'Cancel (Esc)';
  topCancelButton.addEventListener('click', cancel);
  topBar.appendChild(topCancelButton);
  form.appendChild(topBar);

  if (isGuest) {
    const missingIdentity = !(session && session.guestName && session.guestEmail);
    if (missingIdentity) {
      form.appendChild(el(
        'div',
        'jiratack-form-warning',
        'This invitation is missing the reviewer identity. Ask the person who sent it for a new link.',
      ));
    }
    form.appendChild(field('Your Name', guestNameInput));
    form.appendChild(field('Your Email', guestEmailInput));
  }

  function buildTextChangeRow(selection) {
    if (!textChangeState) return null;
    const originalText = String(textChangeState.original || '').trim();
    if (!originalText) return null;

    const panel = el('div', 'jiratack-textchange');

    const head = el('div', 'jiratack-textchange-head');
    head.appendChild(el('span', 'jiratack-textchange-title', 'Text change'));

    const toggle = el('button', 'jiratack-switch jiratack-textchange-toggle');
    toggle.type = 'button';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-checked', 'false');
    toggle.setAttribute('aria-label', 'View suggested text on page');
    toggle.appendChild(el('span', 'jiratack-textchange-toggle-label', 'View on page'));
    const switchTrack = el('span', 'jiratack-switch-track');
    switchTrack.appendChild(el('span', 'jiratack-switch-knob'));
    toggle.appendChild(switchTrack);
    head.appendChild(toggle);

    const editButton = el('button', 'jiratack-textchange-edit', 'Edit');
    editButton.type = 'button';
    head.appendChild(editButton);
    panel.appendChild(head);

    const pair = el('div', 'jiratack-textchange-pair');
    const original = el('span', 'jiratack-textchange-original', originalText);
    original.title = originalText;
    pair.appendChild(original);
    pair.appendChild(el('span', 'jiratack-textchange-arrow', ' \u2192 '));
    const suggested = el('span', 'jiratack-textchange-suggested', textChangeState.suggested || '');
    suggested.title = textChangeState.suggested || '';
    pair.appendChild(suggested);
    panel.appendChild(pair);

    const hint = el('div', 'jiratack-textchange-hint', '');
    panel.appendChild(hint);

    function setPreviewState(on) {
      toggle.setAttribute('aria-checked', on ? 'true' : 'false');
      toggle.classList.toggle('jiratack-switch-on', on);
      if (onPreviewChange) onPreviewChange(on === true);
    }

    function hidePreview() {
      textPreview.hide();
      setPreviewState(false);
      hint.textContent = '';
    }

    function showPreview() {
      const value = String(textChangeState.suggested || '').trim();
      if (!value) {
        setPreviewState(false);
        hint.textContent = 'Write the replacement first.';
        return;
      }
      const mode = textPreview.show({
        text: textChangeState.original,
        range: selection ? selection.range : null,
        anchor: selection ? selection.anchor : null,
        replacement: value,
      });
      if (!mode) {
        setPreviewState(false);
        hint.textContent = 'Select the text again to preview it.';
        return;
      }
      setPreviewState(true);
      hint.textContent = mode === 'inline'
        ? ''
        : 'Previewing with a marker \u2014 this selection spans elements.';
    }

    toggle.addEventListener('click', () => {
      // A re-render can remove the preview while the switch still looks on.
      if (textPreview.isVisible() && !textPreview.isAttached()) {
        textPreview.hide();
        setPreviewState(false);
      }
      if (toggle.getAttribute('aria-checked') === 'true') hidePreview();
      else showPreview();
    });

    editButton.addEventListener('click', () => {
      if (!capturePopoverHost || textComposer) return;
      if (toggle.getAttribute('aria-checked') === 'true') hidePreview();
      const rect = editButton.getBoundingClientRect();
      textComposer = openTextPopover({
        host: capturePopoverHost,
        anchor: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        selection: {
          text: textChangeState.original,
          range: selection ? selection.range : null,
          anchor: selection ? selection.anchor : null,
        },
        initialReplacement: textChangeState.suggested,
        preview: textPreview,
        submitLabel: 'Save',
        onAdd: ({ replacement }) => {
          // The popover stays up for async captures elsewhere, so every
          // caller closes it: this synchronous save closes at once (D61).
          const composer = textComposer;
          textComposer = null;
          if (composer) {
            try { composer.destroy(); } catch (e) { /* already gone */ }
          }
          textChangeState = { original: textChangeState.original, suggested: replacement };
          suggested.textContent = replacement;
          suggested.title = replacement;
          hint.textContent = '';
        },
        onCancel: () => {
          textComposer = null;
        },
      });
    });

    return {
      element: panel,
      hint,
      destroy() {
        hidePreview();
        if (textComposer) {
          try {
            textComposer.destroy();
          } catch (e) {
            // ignore
          }
          textComposer = null;
        }
      },
    };
  }

  // The reviewer's key decision comes first: who is this for. Project and type
  // follow, then the content the popover captured.
  const priorityField = field('Priority', prioritySelect);
  priorityField.classList.add('jiratack-field-priority');
  const assigneeRow = el('div', 'jiratack-assignee-row');
  assigneeRow.appendChild(assigneeWrap);
  assigneeRow.appendChild(priorityField);

  const assignSection = el('section', 'jiratack-form-section jiratack-assignee-card');
  assignSection.appendChild(sectionHead('Assigned to', 'Who should fix this?'));
  assignSection.appendChild(assigneeRow);
  if (!isGuest) assignSection.appendChild(reporterLine);
  form.appendChild(assignSection);

  const ticketSection = el('section', 'jiratack-form-section');
  ticketSection.appendChild(sectionHead('Ticket', 'Where it goes'));
  const metaGrid = el('div', 'jiratack-form-grid');
  metaGrid.appendChild(field('Project', projectSelect || projectInput));
  metaGrid.appendChild(field('Issue type', issueTypeSelect));
  ticketSection.appendChild(metaGrid);
  ticketSection.appendChild(summaryField);
  form.appendChild(ticketSection);

  if (textChangeState) {
    const autoSummary = `Text change: ${String(textChangeState.original || '').slice(0, 60)}`;
    if (!summaryInput.value) {
      summaryInput.value = autoSummary;
      updateSummaryCounter();
    }
    textChangeRow = buildTextChangeRow(textSelection);
    if (textChangeRow) form.appendChild(textChangeRow.element);
  }

  const descriptionSection = el('section', 'jiratack-form-section');
  descriptionSection.appendChild(descriptionField);
  form.appendChild(descriptionSection);

  const evidenceSection = el('section', 'jiratack-form-section');
  evidenceSection.appendChild(sectionHead('Evidence', 'Screenshot is automatic'));
  form.appendChild(evidenceSection);

  const additional = el('details', 'jiratack-additional');
  additional.appendChild(el('summary', 'jiratack-additional-summary', 'Additional fields'));

  const parentInput = textInput('e.g. MM-123', defaultParentKey || '');
  parentInput.id = 'jiratack-parent';
  additional.appendChild(field('Parent key (optional)', parentInput));

  let consoleCheckbox = null;
  const consoleSnapshot = capture && capture.consoleSnapshot ? capture.consoleSnapshot : [];
  if (consoleSnapshot.length > 0) {
    const wrap = el('label', 'jiratack-field jiratack-field-inline');
    consoleCheckbox = el('input', 'jiratack-checkbox');
    consoleCheckbox.type = 'checkbox';
    wrap.appendChild(consoleCheckbox);
    wrap.appendChild(el('span', 'jiratack-field-label', `Include console output (${consoleSnapshot.length} entries)`));
    additional.appendChild(wrap);
  }

  const preview = el('div', 'jiratack-screenshot');

  function renderPreview() {
    preview.textContent = '';
    if (!screenshotDataUrl) {
      preview.style.display = 'none';
      return;
    }
    preview.style.display = 'flex';
    const img = el('img', 'jiratack-screenshot-preview');
    img.src = screenshotDataUrl;
    img.alt = 'Pin screenshot';
    const meta = el('div', 'jiratack-screenshot-meta');
    meta.appendChild(el('span', 'jiratack-screenshot-label', 'Pin screenshot'));
    const remove = el('button', 'jiratack-screenshot-remove', 'Remove');
    remove.type = 'button';
    remove.addEventListener('click', () => {
      screenshotDataUrl = null;
      screenshotFailed = false;
      if (screenshotWarning) screenshotWarning.style.display = 'none';
      renderPreview();
    });
    meta.appendChild(remove);
    preview.appendChild(img);
    preview.appendChild(meta);
  }


  renderPreview();

  // Attach/record are peers; everything captured appears below them.
  const attachRow = el('div', 'jiratack-attach-row');
  const attachmentInput = el('input', 'jiratack-attachment-input');
  attachmentInput.type = 'file';
  attachmentInput.multiple = true;
  const attachButton = el('button', 'jiratack-button jiratack-attach-button', 'Attach files');
  attachButton.type = 'button';
  attachButton.addEventListener('click', () => attachmentInput.click());
  const videoButton = el('button', 'jiratack-button jiratack-record-button', 'Record screen');
  videoButton.type = 'button';
  attachRow.appendChild(attachButton);
  attachRow.appendChild(videoButton);
  attachRow.appendChild(attachmentInput);

  const evidenceList = el('div', 'jiratack-evidence-list');
  evidenceList.appendChild(preview);

  const attachmentList = el('div', 'jiratack-attachment-list');
  evidenceList.appendChild(attachmentList);

  // A skipped selection is a refusal, not a hint: it gets the error palette and
  // an alert role, directly above the standing ceiling note.
  const attachmentWarning = el('div', 'jiratack-attachment-warning', '');
  attachmentWarning.setAttribute('role', 'alert');
  attachmentWarning.style.display = 'none';
  evidenceList.appendChild(attachmentWarning);

  const attachmentNote = el('div', 'jiratack-form-hint', '');
  evidenceList.appendChild(attachmentNote);

  function formatFileSize(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) return '';
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  }

  // The input's FileList cannot be rebuilt, so the form owns the list. A save
  // that fails hands these back to a reopened form unchanged.
  let selectedFiles = Array.isArray(options.initialFiles) ? options.initialFiles.slice() : [];
  // Files the reviewer selected past the ceiling, named back to them.
  let skippedFiles = 0;
  // Why files were dropped: a selection that did not fit, or a recording that
  // needed the slot. The sentence differs because the files were not equal.
  let skippedReason = 'selection';
  // Jira's per-file ceiling in bytes, once it answers.
  let attachmentLimit = 0;

  function hasRecording() {
    return Boolean(videoBlob || videoDataUrl);
  }

  function remainingEvidenceSlots() {
    return remainingSlots(selectedFiles.length, hasRecording());
  }

  function renderAttachmentNote() {
    const parts = [`Up to ${MAX_ATTACHMENTS_PER_TICKET} files per ticket, including a recording.`];
    if (attachmentLimit > 0) {
      parts.push(`Up to ${Math.round(attachmentLimit / (1024 * 1024))} MB per file.`);
    }
    attachmentNote.textContent = parts.join(' ');

    if (skippedFiles > 0) {
      // Reveal before the mutation: a live region that is display:none when its
      // text changes is not reliably announced (same rule as showError).
      attachmentWarning.style.display = 'block';
      const noun = skippedFiles === 1 ? 'file was' : 'files were';
      attachmentWarning.textContent = skippedReason === 'recording'
        ? `${skippedFiles} ${noun} removed to make room for the recording.`
        : `${skippedFiles} ${noun} not added — up to ${MAX_ATTACHMENTS_PER_TICKET} can be attached.`;
      // The list grew before this line, so the refusal sits below the fold.
      revealInForm(attachmentWarning);
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => revealInForm(attachmentWarning));
      }
    } else {
      attachmentWarning.style.display = 'none';
      attachmentWarning.textContent = '';
    }
  }

  function renderAttachmentList() {
    attachmentList.textContent = '';
    selectedFiles.forEach((file, index) => {
      const item = el('div', 'jiratack-attachment-item');
      const name = el('span', 'jiratack-attachment-name', file.name);
      name.title = file.name;
      item.appendChild(name);
      item.appendChild(el('span', 'jiratack-attachment-size', formatFileSize(file.size)));
      const remove = el('button', 'jiratack-attachment-remove', 'Remove');
      remove.type = 'button';
      remove.setAttribute('aria-label', `Remove ${file.name}`);
      remove.addEventListener('click', () => {
        // A capture in flight will occupy a slot when it lands; freeing files
        // now would let the list exceed the ceiling.
        if (recording) return;
        selectedFiles.splice(index, 1);
        skippedFiles = 0;
        renderAttachmentList();
        renderAttachmentNote();
        updateEvidenceButtons();
      });
      item.appendChild(remove);
      attachmentList.appendChild(item);
    });
  }

  attachmentInput.addEventListener('change', () => {
    const incoming = Array.from(attachmentInput.files || []);
    attachmentInput.value = '';
    const plan = takeNewFiles({
      fileCount: selectedFiles.length,
      hasRecording: hasRecording(),
      incoming: incoming.length,
    });
    skippedReason = 'selection';
    skippedFiles = plan.skipped;
    selectedFiles = selectedFiles.concat(incoming.slice(0, plan.taken));
    renderAttachmentList();
    renderAttachmentNote();
    updateEvidenceButtons();
  });
  renderAttachmentList();

  // Screen recording (plan 6.5). WebM because Chrome and Firefox both produce
  // it; MP4 would fork the pipeline and Jira's previewer is not the only
  // consumer — our issue panel plays it from attachment content.
  let videoBlob = null;
  let videoDataUrl = null;
  let recording = null;
  let pickerStopTimer = null;
  const videoStatus = el('div', 'jiratack-form-hint', '');
  const videoPreview = el('video', 'jiratack-video-preview');
  videoPreview.controls = true;
  videoPreview.style.display = 'none';
  videoPreview.style.maxWidth = '100%';
  videoPreview.addEventListener('loadedmetadata', () => {
    try {
      jlog(`[JiraTack] recording: source ${videoPreview.videoWidth}x${videoPreview.videoHeight}, ${Math.round(videoPreview.duration || 0)}s`);
    } catch (e) {
      // Metadata is advisory.
    }
  });
  const videoRemove = el('button', 'jiratack-recording-remove', 'Remove recording');
  videoRemove.type = 'button';
  videoRemove.setAttribute('aria-label', 'Remove the screen recording');
  videoRemove.style.display = 'none';
  const videoRow = el('div', 'jiratack-recording-row');
  videoRow.appendChild(videoStatus);
  videoRow.appendChild(videoRemove);
  videoRemove.addEventListener('click', () => {
    if (recording) return;
    videoDataUrl = null;
    videoBlob = null;
    skippedFiles = 0;
    videoPreview.removeAttribute('src');
    videoPreview.style.display = 'none';
    videoStatus.textContent = '';
    videoRemove.style.display = 'none';
    renderAttachmentNote();
    updateEvidenceButtons();
  });
  evidenceList.appendChild(videoRow);
  evidenceList.appendChild(videoPreview);

  // A recording is held as a base64 string, which is ~1.37x the video and two
  // bytes per character in memory. This is only a sanity ceiling: a 12-second
  // clip is ~2 MB and crashed the browser anyway, so size is NOT the cause
  // (D68 was based on a wrong extrapolation). Do not re-cap duration or
  // bitrate to chase that crash.
  const MAX_RECORDING_CHARS = MAX_UPLOAD_BASE64_CHARS + 64;

  // A clip that arrives fills a slot, so any surplus file is dropped and named.
  function clampFilesForClip() {
    const clamped = clampFilesForRecording(selectedFiles.length);
    if (clamped.dropped === 0) return;
    skippedReason = 'recording';
    skippedFiles = clamped.dropped;
    selectedFiles = selectedFiles.slice(0, clamped.keep);
    renderAttachmentList();
  }

  function setRecordedDataUrl(dataUrl) {
    if (dataUrl.length > MAX_RECORDING_CHARS) {
      videoDataUrl = null;
      videoBlob = null;
      videoPreview.removeAttribute('src');
      videoPreview.style.display = 'none';
      videoRemove.style.display = 'none';
      videoStatus.textContent = '';
      updateEvidenceButtons();
      showError('That recording is too large to attach. Record a shorter clip.');
      return;
    }
    videoDataUrl = dataUrl;
    videoBlob = null;
    // An object URL keeps the binary out of the DOM: assigning the data URL
    // itself held a second copy of the whole string.
    try {
      const comma = dataUrl.indexOf(',');
      const binary = window.atob(dataUrl.slice(comma + 1));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      videoPreview.src = URL.createObjectURL(new Blob([bytes], { type: 'video/webm' }));
    } catch (e) {
      videoPreview.removeAttribute('src');
    }
    videoPreview.style.display = 'block';
    videoRemove.style.display = 'inline-block';
    clampFilesForClip();
    const bytes = Math.round((dataUrl.length * 3) / 4);
    videoStatus.textContent = `Recorded ${(bytes / 1024 / 1024).toFixed(1)} MB`;
    renderAttachmentNote();
    updateEvidenceButtons();
    // The size is the number that matters for upload time; log it so a
    // recorder setting change is verifiable instead of assumed (D72).
    jlog(`[JiraTack] recording: captured ${(bytes / 1024 / 1024).toFixed(1)} MB`);
  }

  function setRecordedBlob(blob) {
    if (blob.size > MAX_UPLOAD_BYTES) {
      videoBlob = null;
      videoDataUrl = null;
      videoPreview.removeAttribute('src');
      videoPreview.style.display = 'none';
      videoRemove.style.display = 'none';
      videoStatus.textContent = '';
      updateEvidenceButtons();
      showError('That recording is too large to attach. Record a shorter clip.');
      return;
    }
    videoBlob = blob;
    videoDataUrl = null;
    // A Blob URL never materialises the video as a string at all.
    videoPreview.src = URL.createObjectURL(blob);
    videoPreview.style.display = 'block';
    videoRemove.style.display = 'inline-block';
    clampFilesForClip();
    videoStatus.textContent = `Recorded ${(blob.size / 1024 / 1024).toFixed(1)} MB`;
    renderAttachmentNote();
    updateEvidenceButtons();
  }

  // At the ceiling the two capture controls say so by being disabled; the note
  // carries the reason. The recording button is left alone mid-recording.
  function updateEvidenceButtons() {
    const full = remainingEvidenceSlots() === 0;
    attachButton.disabled = full;
    attachButton.title = full
      ? `At most ${MAX_ATTACHMENTS_PER_TICKET} files, including a recording. Remove one to add another.`
      : '';
    if (!recording && !hasRecording()) {
      videoButton.disabled = full;
      videoButton.title = full
        ? `At most ${MAX_ATTACHMENTS_PER_TICKET} files, including a recording. Remove one to record.`
        : '';
    }
    renderAttachmentNote();
  }

  function setRecordButtonIdle() {
    videoButton.disabled = false;
    videoButton.textContent = 'Record screen';
    videoButton.classList.remove('jiratack-recording');
    // A failed or cancelled re-record must give the existing clip's Remove
    // button back (RC-6); only an active capture hides it.
    videoRemove.style.display = hasRecording() ? 'inline-block' : 'none';
    updateEvidenceButtons();
  }

  function setRecordButtonRecording() {
    videoButton.disabled = false;
    videoButton.textContent = 'Stop recording';
    videoButton.classList.add('jiratack-recording');
    // The clip is being replaced; removing it mid-capture is not offered.
    videoRemove.style.display = 'none';
  }

  function startTabRecording() {
    jlog(`[JiraTack] recording: tab path (mode=${config.recordMode || 'default'})`);
    videoButton.disabled = true;
    videoStatus.textContent = 'Starting recording…';
    let started = false;

    recording = recordCurrentTab({
      mode: config.recordMode || null,
      onStatus(state) {
        if (state === 'recording') {
          started = true;
          setRecordButtonRecording();
          videoStatus.textContent = 'Recording the current tab. Stops after 60 seconds.';
        } else if (state === 'stopping') {
          videoButton.disabled = true;
          videoStatus.textContent = 'Finishing recording…';
        }
      },
      onResult(dataUrl) {
        recording = null;
        if (destroyed) return;
        setRecordButtonIdle();
        if (!dataUrl) {
          videoStatus.textContent = '';
          showError('Recording could not be saved.');
          return;
        }
        setRecordedDataUrl(dataUrl);
      },
      onError(message) {
        recording = null;
        if (destroyed) return;
        setRecordButtonIdle();
        videoStatus.textContent = '';
        if (started) {
          showError(message || 'Recording failed.');
          return;
        }
        // chrome.tabCapture can be unavailable on a restricted tab. The display
        // picker is the honest fallback, even though it cannot skip its prompt.
        startPickerRecording();
      },
    });

    if (!recording) startPickerRecording();
  }

  async function startPickerRecording() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia || typeof MediaRecorder === 'undefined') {
      showError('Screen recording is not available in this browser.');
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30, displaySurface: 'browser' },
        audio: true,
        preferCurrentTab: true,
        selfBrowserSurface: 'include',
        surfaceSwitching: 'include',
      });
    } catch (e) {
      return; // the picker was dismissed
    }
    const mimeType = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm']
      .find((type) => MediaRecorder.isTypeSupported(type));
    if (!mimeType) {
      stream.getTracks().forEach((track) => track.stop());
      showError('This browser cannot record WebM.');
      return;
    }

    const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 1500000 });
    const chunks = [];
    recorder.addEventListener('dataavailable', (event) => {
      if (event.data && event.data.size) chunks.push(event.data);
    });
    recorder.addEventListener('stop', () => {
      stream.getTracks().forEach((track) => track.stop());
      if (pickerStopTimer) {
        window.clearTimeout(pickerStopTimer);
        pickerStopTimer = null;
      }
      recording = null;
      if (destroyed) return;
      setRecordButtonIdle();
      const blob = new Blob(chunks, { type: 'video/webm' });
      if (!blob.size) {
        showError('Recording could not be saved.');
        return;
      }
      setRecordedBlob(blob);
    });

    const stop = () => {
      if (recorder.state === 'recording') recorder.stop();
    };
    recording = {
      stop,
      destroy() {
        try {
          if (recorder.state !== 'inactive') recorder.stop();
        } catch (e) {
          // ignore
        }
        stream.getTracks().forEach((track) => track.stop());
      },
    };
    stream.getVideoTracks().forEach((track) => track.addEventListener('ended', stop));
    recorder.start();
    setRecordButtonRecording();
    videoStatus.textContent = 'Recording… stops after 60 seconds.';
    pickerStopTimer = window.setTimeout(stop, 60000);
  }

  videoButton.addEventListener('click', () => {
    if (recording) {
      recording.stop();
      videoButton.disabled = true;
      videoStatus.textContent = 'Finishing recording…';
      return;
    }
    // Re-recording replaces the existing clip and does not need a second slot;
    // starting the first one at the ceiling does.
    if (!hasRecording() && remainingEvidenceSlots() === 0) {
      showError(
        `At most ${MAX_ATTACHMENTS_PER_TICKET} files can be attached to one ticket, `
        + 'and a recording counts as one. Remove a file first.',
      );
      return;
    }
    if (supportsTabRecording(config)) startTabRecording();
    else {      // Say which recorder ran: the two paths fail differently (D69).
      jlog(`[JiraTack] recording: picker path (mode=${config.recordMode || 'default'}, channel=${config.channel || 'bookmarklet'})`);
      startPickerRecording();
    }
  });

  evidenceSection.appendChild(attachRow);
  evidenceSection.appendChild(evidenceList);

  const screenshotReason = options.screenshotFailure
    ? String(options.screenshotFailure).trim()
    : '';
  const screenshotWarning = el(
    'div',
    'jiratack-form-warning',
    `Screenshot could not be captured${screenshotReason ? `: ${screenshotReason}` : '.'} `
      + 'Ticket will be created without an image.',
  );
  screenshotWarning.style.display = screenshotFailed ? 'block' : 'none';
  evidenceSection.appendChild(screenshotWarning);

  form.appendChild(additional);

  getAttachmentLimits(config, session).then((limits) => {
    if (!limits || !limits.uploadLimit) return;
    attachmentLimit = limits.uploadLimit;
    renderAttachmentNote();
  }).catch(() => {
    // Limits are advisory; the server still enforces Jira's rule.
  });

  const errorBox = el('div', 'jiratack-form-error');
  errorBox.style.display = 'none';
  errorBox.setAttribute('role', 'alert');
  errorBox.setAttribute('tabindex', '-1');
  form.appendChild(errorBox);

  const actions = el('div', 'jiratack-form-actions');
  const submitButton = el('button', 'jiratack-button jiratack-button-primary', 'Create ticket');
  submitButton.type = 'submit';
  const cancelButton = el('button', 'jiratack-button', 'Cancel');
  cancelButton.type = 'button';
  cancelButton.addEventListener('click', cancel);
  actions.appendChild(submitButton);
  actions.appendChild(cancelButton);
  actions.appendChild(el('span', 'jiratack-form-shortcut', '⌘/Ctrl + Enter'));
  form.appendChild(actions);

  container.appendChild(form);

  // The form scrolls (72vh); an error appended near the bottom is otherwise
  // invisible, which made every validation failure look like nothing happened.
  function revealInForm(node) {
    if (!node || node.style.display === 'none') return;
    try {
      const box = node.getBoundingClientRect();
      const view = form.getBoundingClientRect();
      // The form has sticky bars at both ends; the message must clear the
      // footer, not merely the scrollport, or it lands underneath the buttons.
      // Measure the bars' actual edges rather than subtracting their height:
      // padding/margins between the content and the sticky bar otherwise leave
      // the message a few pixels under it.
      const footerBar = actions.getBoundingClientRect();
      const headerBar = topBar.getBoundingClientRect();
      const visibleBottom = Math.min(view.bottom, footerBar.top);
      const visibleTop = Math.max(view.top, headerBar.bottom);
      // Scroll by the measured delta, not to the end: the attachment warning
      // sits above the recording preview and the additional-fields section, so
      // jumping to the bottom could leave the alert above the visible area
      // (RC-7).
      if (box.bottom > visibleBottom) {
        form.scrollTop += (box.bottom - visibleBottom) + 8;
      } else if (box.top < visibleTop) {
        form.scrollTop -= (visibleTop - box.top) + 8;
      }
    } catch (e) {
      // Measuring can fail before layout; the message is still shown.
    }
  }

  function revealError() {
    revealInForm(errorBox);
  }

  function showError(message) {
    // A live region that is display:none when its text changes is not reliably
    // announced, so reveal the box first.
    errorBox.style.display = 'block';
    errorBox.textContent = message;
    revealError();
    // A reopened form is measured before its first layout, so retry once the
    // frame has been laid out.
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(revealError);
    }
  }

  function showSummaryError(message) {
    summaryError.textContent = message;
    summaryError.style.display = 'block';
    summaryInput.setAttribute('aria-invalid', 'true');
  }

  function hideSummaryError() {
    summaryError.textContent = '';
    summaryError.style.display = 'none';
    summaryInput.removeAttribute('aria-invalid');
  }

  function updateSummaryCounter() {
    summaryCounter.textContent = `${summaryInput.value.length}/215`;
    if (summaryInput.value.trim().length >= 3) hideSummaryError();
  }

  summaryInput.addEventListener('input', updateSummaryCounter);
  updateSummaryCounter();

  function cancel() {
    destroy();
    if (onCancel) onCancel();
  }

  function onKeydown(event) {
    if (event.key !== 'Escape') return;
    // The composer is a child surface; Escape closes it, not the whole draft.
    if (textComposer) return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }

  document.addEventListener('keydown', onKeydown, true);

  function clearError() {
    errorBox.textContent = '';
    errorBox.style.display = 'none';
    hideSummaryError();
  }

  let issueTypesRequestId = 0;

  async function loadIssueTypes(projectKey, options = {}) {
    const silent = Boolean(options.silent);
    issueTypesRequestId += 1;
    const requestId = issueTypesRequestId;

    if (!silent) clearError();
    const normalizedProject = String(projectKey || '').trim().toUpperCase();

    issueTypeSelect.textContent = '';
    const placeholder = el('option', null, normalizedProject ? 'Loading issue types…' : 'Select a project first');
    placeholder.value = '';
    issueTypeSelect.appendChild(placeholder);
    issueTypeSelect.disabled = true;

    if (!normalizedProject) return;

    try {
      const result = await getIssueTypes(config, session, normalizedProject);
      if (requestId !== issueTypesRequestId) return;

  const issueTypes = ((result && result.issueTypes) || []).filter((type) => !type.subtask);
      issueTypeSelect.textContent = '';

      if (issueTypes.length === 0) {
        // Never leave the form unsaveable: if the last ticket had a type, keep
        // it selectable even when Jira returns an empty list for this project.
        if (resolvedDefaultIssueTypeId) {
          const keep = el('option', null, resolvedDefaultIssueTypeName || 'Last used issue type');
          keep.value = String(resolvedDefaultIssueTypeId);
          issueTypeSelect.appendChild(keep);
          issueTypeSelect.value = String(resolvedDefaultIssueTypeId);
          issueTypeSelect.disabled = false;
          return;
        }
        const empty = el('option', null, 'No issue types available');
        empty.value = '';
        issueTypeSelect.appendChild(empty);
        return;
      }

      issueTypes.forEach((type) => {
        const option = el('option', null, type.name);
        option.value = String(type.id);
        issueTypeSelect.appendChild(option);
      });

      if (resolvedDefaultIssueTypeId && issueTypes.some((type) => String(type.id) === String(resolvedDefaultIssueTypeId))) {
        issueTypeSelect.value = String(resolvedDefaultIssueTypeId);
      } else if (resolvedDefaultIssueTypeId) {
        // The previous default is not in this project's creatable list (a
        // subtask type, a moved project, a filtered screen). Keep it visible so
        // the reviewer can still submit the ticket they were writing.
        const keep = el('option', null, resolvedDefaultIssueTypeName || 'Last used issue type');
        keep.value = String(resolvedDefaultIssueTypeId);
        issueTypeSelect.appendChild(keep);
        issueTypeSelect.value = String(resolvedDefaultIssueTypeId);
      } else {
        // Last used, then Task, then anything that is not an Epic.
        const preferred = issueTypes.find((type) => /^task$/i.test(type.name))
          || issueTypes.find((type) => !/^epic$/i.test(type.name))
          || issueTypes[0];
        issueTypeSelect.value = String(preferred.id);
      }
      issueTypeSelect.disabled = false;
    } catch (e) {
      if (requestId !== issueTypesRequestId) return;
      const message = (e && e.message) || 'Failed to load issue types.';
      issueTypeSelect.textContent = '';
      const failed = el('option', null, silent ? 'Select a project first' : message);
      failed.value = '';
      issueTypeSelect.appendChild(failed);
      issueTypeSelect.disabled = true;
      if (silent) {
        clearError();
      } else {
        showError(message);
      }
    }
  }

  (async () => {
    try {
      const result = await getPriorities(config, session);
      const priorities = (result && result.priorities) || [];
      priorities.forEach((priority) => {
        const option = el('option', null, priority.name);
        option.value = String(priority.id);
        prioritySelect.appendChild(option);
      });
      if (resolvedDefaultPriorityId && priorities.some((p) => String(p.id) === String(resolvedDefaultPriorityId))) {
        prioritySelect.value = String(resolvedDefaultPriorityId);
      } else {
        const preferred = priorities.find((p) => /^medium$/i.test(p.name)) || priorities[0];
        if (preferred) prioritySelect.value = String(preferred.id);
      }
    } catch (e) {
      // Priority is optional; leave only "No priority"
    }
  })();

  const initialAssignee = defaultAssignee;
  let assigneeAccountId = initialAssignee && initialAssignee.accountId
    ? String(initialAssignee.accountId)
    : null;
  if (initialAssignee) {
    assigneeInput.value = initialAssignee.displayName || initialAssignee.accountId || '';
  }

  let assigneeDebounce = null;
  let assigneeRequestId = 0;

  function hideTypeahead() {
    typeaheadResults.textContent = '';
    typeaheadResults.style.display = 'none';
  }

  function renderTypeahead(users) {
    typeaheadResults.textContent = '';
    if (!users || users.length === 0) {
      hideTypeahead();
      return;
    }
    typeaheadResults.style.display = 'block';
    users.forEach((user) => {
      const item = el('div', 'jiratack-typeahead-item', user.displayName || user.accountId);
      item.addEventListener('mousedown', (event) => {
        event.preventDefault();
        assigneeAccountId = user.accountId;
        assigneeInput.value = user.displayName || user.accountId;
        hideTypeahead();
      });
      typeaheadResults.appendChild(item);
    });
  }

  assigneeInput.addEventListener('input', () => {
    assigneeAccountId = null;
    if (assigneeDebounce) {
      window.clearTimeout(assigneeDebounce);
      assigneeDebounce = null;
    }

    const query = assigneeInput.value.trim();
    if (query.length === 0) {
      hideTypeahead();
      return;
    }

    assigneeDebounce = window.setTimeout(async () => {
      assigneeDebounce = null;
      const projectKey = getProjectKey();
      if (!projectKey) {
        hideTypeahead();
        return;
      }
      assigneeRequestId += 1;
      const requestId = assigneeRequestId;
      try {
        const result = await searchUsers(config, session, projectKey, query);
        if (requestId !== assigneeRequestId) return;
        renderTypeahead((result && result.users) || []);
      } catch (e) {
        hideTypeahead();
      }
    }, 300);
  });

  assigneeInput.addEventListener('blur', () => {
    window.setTimeout(hideTypeahead, 150);
  });

  function onProjectChanged() {
    const key = getProjectKey();
    if (projectInput && key) projectInput.value = key;
    hideTypeahead();
    loadIssueTypes(key);
  }

  if (projectSelect) {
    projectSelect.addEventListener('change', onProjectChanged);
  } else if (projectInput) {
    projectInput.addEventListener('blur', onProjectChanged);
  }

  clearError();
  const initialProject = getProjectKey();
  if (initialProject) {
    loadIssueTypes(initialProject, { silent: true });
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (submitting) return;
    clearError();
    if (textChangeRow) textChangeRow.hint.textContent = '';

    // The summary is prefilled when a text change is present, so the reviewer
    // sees what will be sent. Do not silently re-derive it if they cleared it.
    const editOriginal = textChangeState ? String(textChangeState.original || '').trim() : '';
    const editReplacement = textChangeState ? String(textChangeState.suggested || '').trim() : '';

    const summary = summaryInput.value.trim();
    const projectKey = getProjectKey();
    const issueTypeId = issueTypeSelect.value.trim();
    const parentKey = parentInput.value.trim();

    if (!projectKey) {
      showError('Select a project.');
      if (projectSelect) projectSelect.focus();
      else if (projectInput) projectInput.focus();
      return;
    }
    if (summary.length < 3) {
      showSummaryError('Summary must be at least 3 characters.');
      summaryInput.focus();
      return;
    }
    if (textChangeRow && editOriginal && !editReplacement) {
      textChangeRow.hint.textContent = 'Write the replacement, or remove the text change.';
      return;
    }
    if (!issueTypeId) {
      showError('Select an issue type.');
      if (!issueTypeSelect.disabled) issueTypeSelect.focus();
      return;
    }
    if (parentKey && !PARENT_KEY_RE.test(parentKey)) {
      additional.open = true;
      showError('Parent key must look like MM-123.');
      parentInput.focus();
      return;
    }

    if (isGuest && !assigneeAccountId) {
      showError('Select a licensed user to assign this ticket to.');
      assigneeInput.focus();
      return;
    }

    const consoleLog = consoleCheckbox && consoleCheckbox.checked
      ? formatConsoleLog(consoleSnapshot)
      : null;

    // Resubmits are refused before a single chunk is uploaded: the server
    // dedupe only fires after the uploads have crossed the wire.
    const submitSig = submitSignature({
      canvasId: config && config.canvasId,
      url: pageUrl,
      summary,
      selector: capture && capture.selector,
      pinPosition: capture && capture.pinPosition,
      textChange: editOriginal && editReplacement
        ? { original: editOriginal, suggested: editReplacement }
        : null,
    });
    if (options.findRecentSubmit) {
      const recent = options.findRecentSubmit(submitSig);
      // Evidence for a refusal, not a behaviour change (D71): a single
      // submission reported "already filed" and nothing recorded why.
      if (options.logDuplicateCheck) {
        options.logDuplicateCheck(submitSig, {
          canvas: config && config.canvasId,
          url: pageUrl,
          summary,
          textChange: editOriginal && editReplacement
            ? { original: editOriginal, suggested: editReplacement }
            : null,
          selector: capture && capture.selector,
          pinPosition: capture && capture.pinPosition,
        }, recent && recent.key ? recent : null);
      }
      if (recent && recent.key) {
        showError(`This exact ticket was already filed as ${recent.key}.`);
        return;
      }
      if (recent && recent.pending) {
        showError('A ticket with these details is still saving. One moment.');
        return;
      }
    }

    submitting = true;
    submitButton.disabled = true;
    submitButton.textContent = 'Creating…';

    let descriptionText = descriptionInput.value;
    if (editOriginal && editReplacement) {
      descriptionText = `Text change\nOriginal: ${editOriginal}\nSuggested: ${editReplacement}\n\n${descriptionText}`;
    }
    const descriptionAdf = descriptionToAdf(descriptionText);
    const textChange = editOriginal && editReplacement
      ? {
        original: editOriginal,
        suggested: editReplacement,
        anchor: options.textSelection && options.textSelection.anchor
          ? options.textSelection.anchor
          : undefined,
      }
      : null;
    const priorityId = prioritySelect.value || null;

    // Everything a reopened form needs, captured before the overlay moves on.
    const draft = {
      summary,
      descriptionText,
      capture,
      submitSig,
      screenshotDataUrl,
      files: selectedFiles.slice(),
      videoBlob,
      videoDataUrl,
      textChange,
      textSelection: options.textSelection || null,
      projectKey,
      issueTypeId,
      priorityId,
      assigneeAccountId: assigneeAccountId || null,
      parentKey: parentKey || null,
      consoleLog,
    };

    // The reviewer's part is done: hand off and let the overlay close. The
    // uploads and the Jira call run behind a pending card (D44).
    const saveId = onStartSave ? onStartSave(draft) : null;

    try {
      const sizeError = validateAttachmentSizes(draft.files, videoDataUrl, videoBlob);
      if (sizeError) throw new Error(sizeError);

      // Sizes go in the log: a crash that correlates with one of these is a
      // memory problem, and the numbers settle it without guesswork (D68).
      const recordingBytes = videoDataUrl
        ? Math.round((videoDataUrl.length * 3) / 4)
        : (videoBlob ? videoBlob.size : 0);
      jlog(`[JiraTack] save: starting (recording ${(recordingBytes / 1024 / 1024).toFixed(1)} MB, files ${draft.files.length})`);

      // The card preview render is independent of the uploads; start it
      // first and let it run alongside them instead of after (D61). On a
      // heavy page the render can take seconds, and it used to sit on the
      // critical path between Create and the Jira call.
      let thumbnailPromise = null;
      if (options.needsCanvasThumbnail && typeof options.captureCanvasThumbnail === 'function') {
        const capture = options.captureCanvasThumbnail;
        thumbnailPromise = Promise.resolve()
          .then(() => capture())
          .catch((e) => ({
            failed: true,
            note: `Page capture failed: ${e && e.message ? e.message : String(e)}`,
          }));
      }

      // The uploads are independent; wait for the slowest, not the sum.
      const [screenshotUploadId, videoUploadId, ...fileUploadIds] = await Promise.all([
        uploadScreenshotIfAny(screenshotDataUrl),
        uploadRecordingIfAny(videoDataUrl, videoBlob),
        ...draft.files.map(uploadFileIfAny),
      ]);
      const attachmentIds = [...fileUploadIds, videoUploadId].filter(Boolean);

      console.log(`[JiraTack] sending ${attachmentIds.length} attachment id(s)`);
      // The first ticket on a canvas also supplies its card preview (D43).
      let canvasThumbnail = null;
      let canvasThumbnailNote = null;
      if (thumbnailPromise) {
        const rendered = await thumbnailPromise;
        if (rendered && typeof rendered === 'object' && rendered.failed) {
          canvasThumbnail = null;
          canvasThumbnailNote = rendered.note;
        } else {
          canvasThumbnail = rendered || null;
        }
        // The page capture can be refused (CSP, a capture race, a page that
        // html2canvas cannot render). The ticket's own screenshot is still a
        // real image of the page, so use it rather than showing no preview.
        if (!canvasThumbnail && screenshotDataUrl) {
          canvasThumbnail = await thumbnailFromDataUrl(screenshotDataUrl);
          if (!canvasThumbnail) canvasThumbnailNote = 'The screenshot could not be scaled for the card.';
        }
        if (!canvasThumbnail && !canvasThumbnailNote) {
          canvasThumbnailNote = screenshotDataUrl
            ? 'No page image was produced.'
            : 'This page produced no screenshot.';
        }
      }

      const result = await createIssue(config, session, {
        canvasId: config.canvasId,
        url: pageUrl,
        pinPosition: capture.pinPosition,
        selector: capture.selector || null,
        captureContext: capture.captureContext || null,
        summary,
        descriptionAdf,
        screenshotUploadId,
        screenshotExpected: screenshotUploadFailed,
        canvasThumbnail,
        canvasThumbnailNote,
        attachmentUploadIds: attachmentIds,
        attachmentFailures: failedAttachmentUploads,
        consoleLog,
        issueTypeId,
        projectKey,
        priorityId: prioritySelect.value || null,
        assigneeAccountId: assigneeAccountId || null,
        parentKey: parentKey || null,
        textChange,
      });

      if (result && result.warning) {
        console.warn(`[JiraTack] Ticket ${result.key} created with warning: ${result.warning}`);
      }

      try { destroy(); } catch (e) { /* the host already closed the form */ }
      if (onCreated) {
        onCreated({
          saveId,
          result,
          capture,
          summary,
          projectKey,
          issueTypeId,
          priorityId,
          textChange,
          parentKey: parentKey || null,
          assignee: assigneeAccountId
            ? {
              accountId: assigneeAccountId,
              displayName: assigneeInput.value.trim() || null,
              avatarUrl: null,
            }
            : null,
        });
      }
    } catch (err) {
      if (onSaveFailed) {
        // The form is already closed; the overlay reopens it with this draft.
        onSaveFailed({ saveId, error: describeError(err), draft });
      } else {
        // No optimistic host (older embed): report in place.
        submitting = false;
        submitButton.disabled = false;
        submitButton.textContent = 'Create ticket';
        showError(describeError(err).message);
      }
    }
  }

  function describeError(err) {
    const code = err && err.code ? `${err.code}: ` : '';
    let message = `${code}${(err && err.message) || 'Failed to create ticket.'}`;
    if (err && err.details) {
      try {
        message += ` — ${JSON.stringify(err.details)}`;
      } catch (e) {
        message += ` — ${String(err.details)}`;
      }
    }
    return { message, code: (err && err.code) || null };
  }

  function validateAttachmentSizes(files, recordingDataUrl, recordingBlob) {
    const mb = Math.round((attachmentLimit > 0 ? attachmentLimit : MAX_UPLOAD_BYTES) / (1024 * 1024));
    const byteLimit = attachmentLimit > 0 ? Math.min(attachmentLimit, MAX_UPLOAD_BYTES) : MAX_UPLOAD_BYTES;
    for (const file of files) {
      if (file.size > byteLimit) return `${file.name} is larger than allowed (${mb} MB).`;
    }
    // Strip the `data:...;base64,` prefix before the 3/4 estimate: counting
    // it made a recording within ~23 bytes of the ceiling look too large (RC-4).
    const recordingBase64 = recordingDataUrl
      ? recordingDataUrl.slice(recordingDataUrl.indexOf(',') + 1)
      : '';
    const bytes = recordingDataUrl
      ? Math.round((recordingBase64.length * 3) / 4)
      : (recordingBlob ? recordingBlob.size : 0);
    // The shared upload ceiling applies even before Jira answers the per-file
    // limit, and to the base64 transport itself (S6-02).
    if (recordingDataUrl && recordingBase64.length > MAX_UPLOAD_BASE64_CHARS) {
      return `The recording is larger than allowed (${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB).`;
    }
    if (bytes > byteLimit) return `The recording is larger than allowed (${mb} MB).`;
    return null;
  }

  async function uploadScreenshotIfAny(dataUrl) {
    if (!dataUrl) return null;
    try {
      return await uploadScreenshot(config, session, dataUrl);
    } catch (e) {
      // Screenshots are optional; never block the ticket on upload failure.
      // The failure is still recorded: the create call carries
      // `screenshotExpected` so the envelope can warn (D61), and the reason
      // lands in the sidebar tooltip via the log buffer.
      screenshotUploadFailed = screenshotUploadFailed || Boolean(dataUrl);
      jlog(`[JiraTack] screenshot: upload failed (${e && e.code ? `${e.code}: ` : ''}${e && e.message ? e.message : String(e)})`);
      return null;
    }
  }

  async function uploadFileIfAny(file) {
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const uploadId = await uploadAttachment(config, session, {
        dataUrl,
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
      });
      console.log(`[JiraTack] attachment upload: ${file.name} ${file.type || '(no type)'} ${file.size}B -> ${uploadId || 'NO ID'}`);
      if (!uploadId) failedAttachmentUploads += 1;
      return uploadId || null;
    } catch (e) {
      // One file's upload failure must not abort the whole ticket (S6-02).
      failedAttachmentUploads += 1;
      jlog(`[JiraTack] attachment upload failed: ${file.name} (${e && e.code ? `${e.code}: ` : ''}${e && e.message ? e.message : String(e)})`);
      return null;
    }
  }

  async function uploadRecordingIfAny(dataUrl, blob) {
    if (!dataUrl && !blob) return null;
    try {
      const recordingDataUrl = dataUrl || await readFileAsDataUrl(blob);
      const uploadId = await uploadAttachment(config, session, {
        dataUrl: recordingDataUrl,
        filename: `jiratack-recording-${Date.now()}.webm`,
        mimeType: 'video/webm',
      });
      if (!uploadId) failedAttachmentUploads += 1;
      return uploadId || null;
    } catch (e) {
      failedAttachmentUploads += 1;
      jlog(`[JiraTack] recording upload failed: (${e && e.code ? `${e.code}: ` : ''}${e && e.message ? e.message : String(e)})`);
      return null;
    }
  }

  form.addEventListener('submit', handleSubmit);
  form.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      handleSubmit(event);
    }
  });

  // Restore only now: a restored clip can call showError, which needs the error
  // box and the action row to exist (they are declared above this point).
  if (options.initialVideoDataUrl) {
    setRecordedDataUrl(options.initialVideoDataUrl);
  } else if (options.initialVideoBlob) {
    setRecordedBlob(options.initialVideoBlob);
  }

  updateEvidenceButtons();
  if (options.initialError) showError(options.initialError);

  // Assignee is the key field, so it gets focus first. If no project is
  // resolved the ticket cannot be created, and that control is the honest
  // target instead.
  const initialProjectKey = getProjectKey();
  if (!initialProjectKey) {
    if (projectSelect) projectSelect.focus();
    else if (projectInput) projectInput.focus();
  } else {
    try {
      assigneeInput.focus({ preventScroll: false });
      if (assigneeInput.value) assigneeInput.select();
    } catch (e) {
      assigneeInput.focus();
    }
  }

  function destroy() {
    destroyed = true;
    textPreview.hide();
    if (textChangeRow) textChangeRow.destroy();
    if (recording) {
      try {
        recording.destroy();
      } catch (e) {
        // ignore
      }
      recording = null;
    }
    document.removeEventListener('keydown', onKeydown, true);
    if (assigneeDebounce) {
      window.clearTimeout(assigneeDebounce);
      assigneeDebounce = null;
    }
    issueTypesRequestId += 1;
    assigneeRequestId += 1;
    container.textContent = '';
  }

  return { destroy };
}
