import React, { useCallback, useEffect, useRef, useState } from 'react';
import { router, view } from '@forge/bridge';
import {
  aggregate,
  buildBrowseUrl,
  buildJqlUrl,
  createExtensionLogin,
  deleteCanvas,
  archiveCanvas,
  createCanvasFolder,
  deleteCanvasFolder,
} from './api';
import CanvasTable from './components/CanvasTable';
import CanvasCards from './components/CanvasCards';
import CanvasDetail from './components/CanvasDetail';
import QaSettings from './components/QaSettings';
import InstallDiagram from './components/InstallDiagram';
import CanvasTutorial from './components/CanvasTutorial';
import { parseRoute } from './route.js';
import CreateCanvasPanel from './components/CreateCanvasPanel';
import BookmarkletModal from './components/BookmarkletModal';
import ConfirmDialog from './components/ConfirmDialog';
import GuestLinkModal from './components/GuestLinkModal';
import MoveCanvasModal from './components/MoveCanvasModal';
import BookmarkScopeDrawer from './components/BookmarkScopeDrawer';
import FolderIcon from './components/FolderIcon';

const VIEW_KEY = 'jiratack:dashboardView';
const SUMMARY_KEY_PREFIX = 'jiratack:dashboardSummary:v1:';
const SUMMARY_MAX_CHARS = 2500000;
const AUTO_REFRESH_MS = 10 * 60 * 1000;

function summaryKey(accountId, siteId) {
  return `${SUMMARY_KEY_PREFIX}${siteId || 'unknown'}:${accountId || 'unknown'}`;
}

function readSummaryCache(accountId, siteId) {
  try {
    const raw = window.localStorage.getItem(summaryKey(accountId, siteId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.accountId !== accountId) return null;
    if (!parsed.data || !Array.isArray(parsed.data.canvases)) return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

/**
 * Keep the last successful aggregate in the browser so the dashboard paints
 * immediately and refreshes behind it. Thumbnails are dropped if they would
 * blow the (small) local storage budget.
 */
function writeSummaryCache(accountId, siteId, data) {
  try {
    const payload = { accountId, siteId, at: Date.now(), data };
    let text = JSON.stringify(payload);
    if (text.length > SUMMARY_MAX_CHARS) {
      const slim = {
        ...data,
        canvases: (data.canvases || []).map(({ thumbnail, ...rest }) => rest),
      };
      text = JSON.stringify({ accountId, at: Date.now(), data: slim });
    }
    if (text.length > SUMMARY_MAX_CHARS) return;
    window.localStorage.setItem(summaryKey(accountId, siteId), text);
  } catch (e) {
    // A full or unavailable store only costs the next visit a spinner.
  }
}

function relativeAge(at) {
  if (!at) return '';
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes === 1) return '1 min ago';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
}

function readView() {
  try {
    return window.localStorage.getItem(VIEW_KEY) === 'table' ? 'table' : 'cards';
  } catch (e) {
    return 'cards';
  }
}

function readRouteKey() {
  return parseRoute(String(window.location.hash || ''));
}

/**
 * Flow 1 (D46): the dashboard cannot call `chrome.*`, so it posts to the parent
 * window where the extension's relay listens and waits for the matching answer.
 * A null result means the extension is not installed (or did not answer).
 */
/**
 * The Jira site's origin, for addressing the parent frame. Null when the base
 * URL is missing or not https — a caller that is about to send a credential
 * must not fall back to `*` (D112 follow-up, RD-10).
 */
function jiraOrigin(baseUrl) {
  try {
    const url = new URL(String(baseUrl || ''));
    return url.protocol === 'https:' ? url.origin : null;
  } catch (e) {
    return null;
  }
}

function askExtension(payload, expectedType, requestId, timeoutMs, targetOrigin = '*') {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || window.parent === window) {
      resolve(null);
      return;
    }
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      resolve(null);
    }, timeoutMs);
    function onMessage(event) {
      if (event.source !== window.parent) return;
      if (targetOrigin !== '*' && event.origin !== targetOrigin) return;
      const data = event.data;
      if (!data || data.source !== 'jiratack' || data.type !== expectedType) return;
      if (data.requestId !== requestId) return;
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(data);
    }
    window.addEventListener('message', onMessage);
    try {
      window.parent.postMessage(payload, targetOrigin);
    } catch (e) {
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(null);
    }
  });
}

function requestId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export default function App() {
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [cacheAt, setCacheAt] = useState(null);
  const [, setClock] = useState(0);
  const [error, setError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [canvases, setCanvases] = useState([]);
  const [registryFolders, setRegistryFolders] = useState([]);
  const [hasAccess, setHasAccess] = useState(true);
  const [jiraBaseUrl, setJiraBaseUrl] = useState(null);
  const [store, setStore] = useState({ chrome: '', firefox: '' });
  const [isAdmin, setIsAdmin] = useState(false);
  const [qaAvailable, setQaAvailable] = useState(false);
  const [meter, setMeter] = useState(null);
  const [truncated, setTruncated] = useState(false);
  const [search, setSearch] = useState('');
  const [modal, setModal] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  // Set after a create so the new canvas is the first card, even before its
  // seed ticket is indexed. Cleared when the reviewer opens a canvas.
  const [createdKey, setCreatedKey] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [viewArchived, setViewArchived] = useState(false);
  const [guestMode, setGuestMode] = useState(null);
  const [bookmarkOpen, setBookmarkOpen] = useState(false);
  const [extension, setExtension] = useState({
    status: 'unknown', // unknown | absent | present | connecting | connected | error
    message: '',
    displayName: null,
  });
  const [view, setView] = useState(readView);
  const [tutorialOpen, setTutorialOpen] = useState(false);
  const tutorialTouched = useRef(false);
  const [folderFilter, setFolderFilter] = useState('');
  const [moveCanvas, setMoveCanvas] = useState(null);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState(null);
  const [folder, setFolder] = useState('');
  const [project, setProject] = useState('');
  const [masterTicket, setMasterTicket] = useState(null);
  const [ticketProjects, setTicketProjects] = useState([]);
  const [createProjects, setCreateProjects] = useState([]);
  const [route, setRoute] = useState(readRouteKey);
  const hasDataRef = useRef(false);
  const hydratedRef = useRef(false);
  const accountIdRef = useRef(null);
  const siteIdRef = useRef(null);
  const lastLoadedAtRef = useRef(0);
  const loadRef = useRef(null);

  useEffect(() => {
    const onHash = () => setRoute(readRouteKey());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    if (project && !ticketProjects.includes(project)) setProject('');
  }, [project, ticketProjects]);

  const applyAggregate = useCallback((data) => {
    setCanvases(data.canvases || []);
    setRegistryFolders(Array.isArray(data.folders) ? data.folders : []);
    setHasAccess(data.hasAccess !== false);
    setJiraBaseUrl(data.jiraBaseUrl || null);
    setMasterTicket(data.masterTicket || null);
    setTicketProjects(Array.isArray(data.ticketProjects) ? data.ticketProjects : []);
    setCreateProjects(Array.isArray(data.createProjects) ? data.createProjects : []);
    setStore(data.store || { chrome: '', firefox: '' });
    setIsAdmin(data.isAdmin === true);
    setQaAvailable(data.qaAvailable === true);
    setMeter(data.meter || null);
    setTruncated(data.truncated === true);
    setCacheAt(data.cachedAt || Date.now());
    hasDataRef.current = true;
  }, []);

  const load = useCallback(async (options = {}) => {
    const refresh = options.refresh === true;
    const silent = options.silent === true;
    let accountId = accountIdRef.current;
    let siteId = siteIdRef.current;
    if (!accountId) {
      try {
        const context = await view.getContext();
        accountId = (context && context.accountId) || 'unknown';
        siteId = (context && (context.cloudId || context.siteId)) || 'unknown';
      } catch (e) {
        accountId = 'unknown';
        siteId = 'unknown';
      }
      accountIdRef.current = accountId;
      siteIdRef.current = siteId;
    }

    // Paint from the last successful response before touching the network.
    if (!hydratedRef.current) {
      hydratedRef.current = true;
      const local = readSummaryCache(accountId, siteId);
      if (local) {
        applyAggregate(local.data);
        setCacheAt(local.data.cachedAt || local.at);
        setLoading(false);
      }
    }

    if (refresh) setRefreshing(true);
    else if (!hasDataRef.current && !silent) setLoading(true);
    setError(null);

    let data = null;
    let failed = false;
    try {
      // The first call may serve a stored server summary and mark it stale; the
      // stale path below asks for a fresh one after the UI has painted.
      const aggregateResult = await aggregate({ allowStale: !refresh, refresh });
      if (aggregateResult && aggregateResult.ok && aggregateResult.data) {
        data = aggregateResult.data;
        applyAggregate(data);
        writeSummaryCache(accountId, siteId, data);
        lastLoadedAtRef.current = Date.now();
        if (data.stale && !refresh) {
          setRefreshing(true);
          window.setTimeout(() => {
            if (loadRef.current) loadRef.current({ refresh: true, silent: true });
          }, 0);
        }
      } else {
        failed = true;
        setError(
          (aggregateResult && aggregateResult.error && aggregateResult.error.message)
            || 'Failed to load canvases.',
        );
        if (!hasDataRef.current) setCanvases([]);
      }
    } catch (e) {
      failed = true;
      setError(e && e.message ? e.message : String(e));
      if (!hasDataRef.current) setCanvases([]);
    }

    setLoading(false);
    if (refresh || failed || !data || !data.stale) setRefreshing(false);
    return data;
  }, [applyAggregate]);
  loadRef.current = load;

  useEffect(() => {
    load();
  }, [load]);

  // Keep "Updated N min ago" honest without re-rendering for anything else.
  useEffect(() => {
    const timer = window.setInterval(() => setClock((value) => value + 1), 60000);
    return () => window.clearInterval(timer);
  }, []);

  // Counts live in a 10-minute server cache. Returning to the tab after that
  // window refreshes them; coming back sooner reuses the painted list.
  useEffect(() => {
    const maybeRefresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (!lastLoadedAtRef.current) return;
      if (Date.now() - lastLoadedAtRef.current < AUTO_REFRESH_MS) return;
      if (loadRef.current) loadRef.current({ refresh: true, silent: true });
    };
    window.addEventListener('focus', maybeRefresh);
    document.addEventListener('visibilitychange', maybeRefresh);
    return () => {
      window.removeEventListener('focus', maybeRefresh);
      document.removeEventListener('visibilitychange', maybeRefresh);
    };
  }, []);

  // Flow 1 (D46): ping the extension's Jira relay so the card can say whether
  // this browser already has it. Stops once connected, and is harmless when the
  // page is not embedded (askExtension resolves null immediately).
  useEffect(() => {
    // Stop polling for the extension once this browser is connected: the
    // connection is durable until replaced from another Jira site (S8-02).
    if (extension.status === 'connected') return undefined;
    let cancelled = false;
    let timer = null;
    async function ping() {
      const id = requestId('ping');
      const answer = await askExtension(
        { source: 'jiratack', type: 'jiratack-extension-ping', requestId: id },
        'jiratack-extension-pong',
        id,
        1200,
      );
      if (cancelled) return;
      setExtension((prev) => (prev.status === 'connected'
        ? prev
        : { status: answer ? 'present' : 'absent', message: '', displayName: prev.displayName }));
      timer = window.setTimeout(ping, 3000);
    }
    ping();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [extension.status]);

  function switchView(next) {
    setView(next);
    try {
      window.localStorage.setItem(VIEW_KEY, next);
    } catch (e) {
      // ignore
    }
  }

  function openCanvas(canvas) {
    setCreatedKey(null);
    window.location.hash = `#/canvas/${encodeURIComponent(canvas.canvasKey)}`;
  }

  function openCanvasFields(canvas) {
    window.location.hash = `#/canvas/${encodeURIComponent(canvas.canvasKey)}/fields`;
  }

  function closeCanvas() {
    window.location.hash = '#/canvases';
  }

  function handleUniversalBookmarklet() {
    setBookmarkOpen(true);
  }

  function openGuest(mode = 'extension') {
    setGuestMode(mode);
  }

  function openStore(browser) {
    const raw = browser === 'firefox' ? store.firefox : store.chrome;
    const url = /^https:\/\//i.test(raw || '') ? raw : '';
    if (!url) {
      setActionError({
        message: `The ${browser === 'firefox' ? 'Firefox add-on' : 'Chrome extension'} is not published yet — use the bookmarklet for now.`,
      });
      return;
    }
    router.open(url);
  }

  async function handleConnectExtension() {
    setExtension({ status: 'connecting', message: '', displayName: null });

    // The code is a one-time credential: it is only posted to the Jira site's
    // own origin, never to '*'. Without a known origin we do not mint it.
    const parentTarget = jiraOrigin(jiraBaseUrl);
    if (!parentTarget) {
      setExtension({
        status: 'error',
        message: 'Could not determine the Jira site address. Reload the page and try again.',
        displayName: null,
      });
      return;
    }

    const result = await createExtensionLogin();
    if (!result || !result.ok) {
      setExtension({
        status: 'error',
        message: (result && result.error && result.error.message) || 'Could not start the sign-in.',
        displayName: null,
      });
      return;
    }

    const data = result.data || {};
    const id = requestId('connect');
    const answer = await askExtension(
      {
        source: 'jiratack',
        type: 'jiratack-extension-connect',
        requestId: id,
        apiUrl: data.apiUrl,
        code: data.code,
      },
      'jiratack-extension-connect-result',
      id,
      8000,
      parentTarget,
    );

    if (!answer) {
      setExtension({
        status: 'error',
        message: 'The extension is not detected. Install it, then reload this page and try again.',
        displayName: null,
      });
      return;
    }
    if (!answer.ok) {
      setExtension({
        status: 'error',
        message: answer.error || 'The extension could not sign in.',
        displayName: null,
      });
      return;
    }
    setExtension({ status: 'connected', message: '', displayName: answer.displayName || null });
  }

  function handleOpenJira(canvas) {
    const url = buildJqlUrl(jiraBaseUrl, canvas && canvas.canvasKey);
    if (!url) {
      setActionError({ canvasName: canvas && canvas.canvasName, message: 'Jira base URL is unavailable.' });
      return;
    }
    router.open(url);
  }

  /**
   * Open the canvas's page, with JiraTack running on it when the extension can.
   * The extension has the tab and the injection; the dashboard only has a URL,
   * so without it the page opens and the reviewer is told what to click.
   */
  async function openCanvasPage(canvas) {
    const url = (canvas && canvas.targetUrl)
      || (canvas && Array.isArray(canvas.urls) && canvas.urls[0] && canvas.urls[0].url)
      || '';
    if (!url) {
      setActionError({
        canvasName: canvas && canvas.canvasName,
        message: 'This canvas has no page yet. Create a pin to record one.',
      });
      return;
    }
    setNotice(null);
    const id = requestId('open');
    const answer = await askExtension(
      {
        source: 'jiratack',
        type: 'jiratack-open-canvas',
        requestId: id,
        url,
        canvasId: canvas.canvasKey,
        canvasName: canvas.canvasName,
      },
      'jiratack-open-canvas-result',
      id,
      9000,
    );
    if (answer && answer.ok) return;
    openExternal(url);
    setNotice(
      answer && answer.error && answer.error !== 'not-connected'
        ? `The page opened, but JiraTack could not start on it (${answer.error}). Open the bookmark there to review.`
        : 'JiraTack is not connected in this browser — open the JiraTack bookmark on that page to start reviewing.',
    );
  }

  function handleArchiveCanvas(canvas) {
    setConfirm({
      kind: 'archive',
      canvas,
      title: 'Archive canvas',
      message:
        'The canvas will be hidden from the dashboard and launcher. Jira tickets are not changed. You can permanently delete it later from the archived view.',
      confirmLabel: 'Archive canvas',
      destructive: false,
    });
  }

  function handleDeleteCanvas(canvas) {
    setConfirm({
      kind: 'delete',
      canvas,
      title: 'Permanently delete canvas',
      message:
        'This permanently removes the canvas from JiraTack. It is only allowed when every ticket in the canvas is Done. Jira tickets themselves are not deleted.',
      confirmLabel: 'Permanently delete',
      destructive: true,
    });
  }

  async function handleCreateFolder(event) {
    if (event && event.preventDefault) event.preventDefault();
    const name = newFolderName.trim();
    if (!name) return;
    setFolderBusy(true);
    setFolderError(null);
    try {
      const result = await createCanvasFolder(name);
      if (!result || !result.ok) {
        setFolderError((result && result.error && result.error.message) || 'That folder could not be created.');
        return;
      }
      setNewFolderName('');
      setNewFolderOpen(false);
      // The response already carries the list; a full reload would re-run the
      // Jira search for a change that only touches folder names.
      applyFolderNames(result.data && result.data.folders);
    } catch (e) {
      setFolderError(e && e.message ? e.message : 'That folder could not be created.');
    } finally {
      setFolderBusy(false);
    }
  }

  function handleDeleteFolder(name) {
    setConfirm({
      kind: 'folder',
      folder: name,
      title: 'Delete folder',
      message:
        'Only an empty live folder can be deleted. Move its canvases out, or archive them, first. Archived canvases keep their folder and are not affected.',
      confirmLabel: 'Delete folder',
      destructive: true,
    });
  }

  async function confirmAction() {
    if (!confirm) return;
    const canvas = confirm.canvas;
    const kind = confirm.kind;
    const folderName = confirm.folder;
    setConfirm(null);
    setActionError(null);

    if (kind === 'folder') {
      try {
        const result = await deleteCanvasFolder(folderName);
        if (!result || !result.ok) {
          setFolderError((result && result.error && result.error.message) || 'That folder could not be deleted.');
          return;
        }
        applyFolderNames(result.data && result.data.folders);
        if (folder === folderName) setFolder('');
      } catch (e) {
        setFolderError(e && e.message ? e.message : 'That folder could not be deleted.');
      }
      return;
    }

    try {
      const result = kind === 'archive'
        ? await archiveCanvas(canvas)
        : await deleteCanvas(canvas);
      if (!result || !result.ok) {
        setActionError({
          canvasName: canvas && canvas.canvasName,
          message:
            (result && result.error && result.error.message)
            || (kind === 'archive' ? 'Failed to archive canvas.' : 'Failed to delete canvas.'),
        });
        return;
      }
      if (kind === 'delete' && route.key && canvas && canvas.canvasKey === route.key) closeCanvas();
      load();
    } catch (e) {
      setActionError({ canvasName: canvas && canvas.canvasName, message: e && e.message ? e.message : String(e) });
    }
  }

  const visibleCanvases = canvases.filter((canvas) =>
    viewArchived ? canvas.archived === true : canvas.archived !== true,
  );

  const folderCounts = visibleCanvases.reduce((map, canvas) => {
    const name = canvas.folder || '';
    map.set(name, (map.get(name) || 0) + 1);
    return map;
  }, new Map());

  // Live and archived folders are separate worlds (D90): the live rail is the
  // registry plus live labels (so an empty folder can be kept), while the
  // archived rail is only what archived canvases carry. Deleting a live folder
  // therefore cannot disturb an archived grouping.
  const mergeNames = (lists) => Array.from(new Map(
    lists
      .flat()
      .filter(Boolean)
      .map((name) => [String(name).toLowerCase(), name]),
  ).values()).sort((a, b) => a.localeCompare(b));

  const liveCanvases = canvases.filter((canvas) => canvas.archived !== true);
  const archivedCanvases = canvases.filter((canvas) => canvas.archived === true);
  const liveFolderNames = mergeNames([registryFolders, liveCanvases.map((canvas) => canvas.folder)]);
  const archivedFolderNames = mergeNames([archivedCanvases.map((canvas) => canvas.folder)]);
  const allFolderNames = mergeNames([liveFolderNames, archivedFolderNames]);
  const folderNames = viewArchived ? archivedFolderNames : liveFolderNames;

  const shownFolders = folderFilter.trim()
    ? folderNames.filter((name) => name.toLowerCase().includes(folderFilter.trim().toLowerCase()))
    : folderNames;

  const unfiledCount = folderCounts.get('') || 0;

  const toggleArchivedView = () => {
    const next = !viewArchived;
    setViewArchived(next);
    const nextFolders = next ? archivedFolderNames : liveFolderNames;
    if (folder && folder !== '__unfiled__' && !nextFolders.includes(folder)) setFolder('');
  };

  const selectFolder = (name) => {
    setFolder(name ? name : '__unfiled__');
  };

  const applyFolderNames = (folders) => {
    if (Array.isArray(folders)) setRegistryFolders(folders);
  };

  const rememberFolder = (name) => {
    if (!name) return;
    setRegistryFolders((list) => {
      if (list.some((item) => item.toLowerCase() === name.toLowerCase())) return list;
      return [...list, name].sort((a, b) => a.localeCompare(b));
    });
  };

  const applyCanvasFolder = (canvasKey, name) => {
    setCanvases((list) => list.map((canvas) => (
      canvas.canvasKey === canvasKey ? { ...canvas, folder: name || null } : canvas
    )));
  };

  const startCreate = () => {
    setViewArchived(false);
    setCreateOpen(true);
    window.requestAnimationFrame(() => {
      const target = document.getElementById('canvas-create');
      if (target && target.scrollIntoView) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const onTutorialToggle = (event) => {
    tutorialTouched.current = true;
    setTutorialOpen(event.currentTarget.open);
  };

  useEffect(() => {
    if (loading || viewArchived || tutorialTouched.current) return;
    if (visibleCanvases.length === 0) setTutorialOpen(true);
  }, [loading, viewArchived, visibleCanvases.length]);

  const inFolder = (canvas) => {
    if (!folder) return true;
    if (folder === '__unfiled__') return !canvas.folder;
    return canvas.folder === folder;
  };

  const filteredCanvases = visibleCanvases.filter((canvas) =>
    inFolder(canvas)
    && (!project || canvas.seedProject === project)
    && (String(canvas.canvasName || '').toLowerCase().includes(search.trim().toLowerCase())
      || String(canvas.canvasKey || '').toLowerCase().includes(search.trim().toLowerCase())),
  );

  // A canvas the reviewer just created belongs at the top of the landing page.
  const orderedCanvases = createdKey
    ? [...filteredCanvases].sort((left, right) => {
        if (left.canvasKey === createdKey) return -1;
        if (right.canvasKey === createdKey) return 1;
        return 0;
      })
    : filteredCanvases;

  const routedCanvas = route.key
    ? canvases.find((canvas) => canvas.canvasKey === route.key)
    : null;

  return (
    <div className="jt-app">
      <header className="jt-header">
        <div>
          <h1>JiraTack</h1>
          <p className="jt-subtitle">Pin feedback on any page and turn it into Jira tickets.</p>
          {isAdmin && meter && meter.total > 0 && (
            <p className="jt-meter">
              {meter.total} {meter.total === 1 ? 'person' : 'people'} active in the last {meter.windowMinutes} minutes
              {meter.guests > 0 ? ` (${meter.guests} guest${meter.guests === 1 ? '' : 's'})` : ''}.
            </p>
          )}
        </div>
        <nav className="jt-anchors" aria-label="Sections">
          <a href="#/install" aria-current={route.view === 'install' ? 'page' : undefined}>Get started</a>
          <a href="#/canvases" aria-current={route.view === 'canvases' ? 'page' : undefined}>Canvases</a>
          {(isAdmin || qaAvailable) && (
            <a href="#/qa" aria-current={route.view === 'qa' ? 'page' : undefined}>QA settings</a>
          )}
        </nav>
      </header>

      {notice && (
        <div className="jt-banner jt-banner-info">
          {notice}
          <button type="button" className="jt-link-button" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      )}

      {actionError && (
        <div className="jt-banner jt-banner-error">
          {actionError.canvasName ? <strong>{actionError.canvasName}: </strong> : null}
          {actionError.message}
        </div>
      )}

      {error && <div className="jt-banner jt-banner-error">{error}</div>}
      {truncated && (
        <div className="jt-banner jt-banner-info" role="status">
          Counts and lists may be incomplete: the ticket scan stopped at the 2,000-ticket cap.
        </div>
      )}

      <section className="jt-section" id="install" hidden={route.view !== 'install'}>
        <h2>Start using JiraTack</h2>
        <p className="jt-lede">
          JiraTack turns what you can see in a browser into a Jira ticket. Drop a pin on a layout
          bug, a typo or a missing link and the ticket carries a screenshot, the page URL and the
          element it came from — and the QA tools file a page&apos;s findings in one click.
        </p>

        <InstallDiagram />

        <div className="jt-paths">
          <article className="jt-path">
            <h3>Use JiraTack yourself</h3>
            <p className="jt-muted">
              For anyone with a Jira account — if you can open Jira, you have a JiraTack seat.
            </p>

            <ol className="jt-steps">
              <li>
                <strong>Add it to your browser.</strong>
                <div className="jt-way">
                  <h4>
                    Extension <span className="jt-recommended">Recommended</span>
                  </h4>
                  <p>
                    Everything the bookmarklet does, plus what it cannot: <strong>screencast
                    recording</strong> of the page and the <strong>QA tools pack</strong> (spelling,
                    links, accessibility, readability and more). It also keeps working on sites whose
                    security policy blocks the bookmarklet.
                  </p>
                  <div className="jt-install-actions">
                    <button type="button" className="jt-button" onClick={() => openStore('chrome')}>
                      Get Chrome extension
                    </button>
                    <button type="button" className="jt-button" onClick={() => openStore('firefox')}>
                      Get Firefox add-on
                    </button>
                    <button
                      type="button"
                      className="jt-button jt-button-primary"
                      disabled={!hasAccess || extension.status === 'connecting'}
                      onClick={handleConnectExtension}
                    >
                      {extension.status === 'connected' ? 'Connected' : 'Connect this browser'}
                    </button>
                  </div>
                  <p className={`jt-connect-status jt-connect-${extension.status}`}>
                    {extension.status === 'connected'
                      ? `Connected${extension.displayName ? ` as ${extension.displayName}` : ''} — this browser is signed in.`
                      : extension.status === 'connecting'
                        ? 'Connecting…'
                        : extension.status === 'error'
                          ? extension.message
                          : extension.status === 'present'
                            ? 'Extension detected — click Connect this browser.'
                            : extension.status === 'absent'
                              ? 'Extension not detected in this browser yet.'
                              : 'Checking for the extension…'}
                  </p>
                  <details className="jt-note">
                    <summary>Using more than one Jira site</summary>
                    <p>
                      JiraTack is installed separately on each Jira site. This browser is
                      connected to one site at a time.
                    </p>
                    <p>To switch:</p>
                    <ol>
                      <li>
                        Open this same JiraTack page on the new Jira site
                        (<code>Apps → JiraTack</code>).
                      </li>
                      <li>Click <strong>Connect this browser</strong>.</li>
                    </ol>
                    <p>
                      The new site replaces the old connection. You do not need to uninstall or
                      reinstall the extension. Sign in with your Jira account for that site —
                      there is no separate JiraTack password.
                    </p>
                    <p>
                      If you use the bookmarklet instead, open JiraTack on the new site and use
                      that site&apos;s bookmarklet link.
                    </p>
                  </details>
                  {/* TEMPORARY (D46): the unpacked fallback goes away with the store listing. */}
                  <details className="jt-note">
                    <summary>Installing the unpacked build</summary>
                    <p>
                      While the store listing is pending: Chrome → <em>Developer mode → Load
                      unpacked</em> → <code>dist/extension-chrome</code>; Firefox →{' '}
                      <em>about:debugging → Load Temporary Add-on</em> →{' '}
                      <code>dist/extension-firefox/manifest.json</code>.
                    </p>
                  </details>
                </div>

                <div className="jt-way">
                  <h4>Bookmarklet</h4>
                  <p>
                    Nothing to install. Choose it if you <strong>cannot add an extension</strong> —
                    an IT-managed browser, no store access — if you are on a browser with no
                    extension build, or if you would rather not install one. It works in any
                    browser that supports bookmarks, though a page&apos;s security policy can block it
                    on some sites.
                  </p>
                  <div className="jt-install-actions">
                    <button
                      type="button"
                      className="jt-button jt-button-primary"
                      onClick={handleUniversalBookmarklet}
                    >
                      Get bookmark
                    </button>
                  </div>
                </div>

                <p className="jt-muted jt-browser-note">
                  <strong>Which browsers?</strong> Extension builds are published for Chrome and
                  Firefox. Other Chromium browsers (Edge, Brave, Arc) can usually install the Chrome
                  build — some need <em>Allow extensions from other stores</em>. Safari has no
                  JiraTack extension, so use the bookmarklet there.
                </p>
              </li>
              <li>
                <strong>Open any page and click it.</strong> Sign in once; the JiraTack sidebar
                appears beside the page.
              </li>
              <li>
                <strong>Pin what is wrong.</strong> Select text to suggest an edit, or pin an
                element for anything else — the ticket is one click away.
              </li>
            </ol>
          </article>

          <article className="jt-path">
            <h3>Invite a guest reviewer</h3>
            <p className="jt-muted">
              For people who are <strong>not in Jira</strong> — clients, agencies, stakeholders.
              They have no Jira account and no JiraTack seat, so they get a link instead, limited to
              the canvases you choose.
            </p>

            <ol className="jt-steps">
              <li>Choose the canvases they may see.</li>
              <li>Add their name and email.</li>
              <li>
                Send the link — they add the extension or bookmarklet in one click, and can file
                tickets on your behalf.
              </li>
            </ol>

            <div className="jt-install-actions">
              <button
                type="button"
                className="jt-button jt-button-primary"
                disabled={!hasAccess}
                onClick={() => openGuest()}
              >
                Invite a guest
              </button>
            </div>
          </article>
        </div>
      </section>

      {route.view === 'qa' && (
        <section className="jt-section" id="qa">
          <QaSettings
            isAdmin={isAdmin}
            onBack={() => {
              window.location.hash = '#/canvases';
            }}
          />
        </section>
      )}

      <section className="jt-section" id="canvases" hidden={route.view !== 'canvases'}>
        {routedCanvas ? (
          <CanvasDetail
            canvas={routedCanvas}
            initialTab={route.tab}
            jiraBaseUrl={jiraBaseUrl}
            buildJqlUrl={buildJqlUrl}
            onBack={closeCanvas}
            onRefresh={load}
            onOpenJira={handleOpenJira}
            onGuestLink={() => openGuest()}
            folders={allFolderNames}
            qaAvailable={qaAvailable}
          />
        ) : (
          <>
            <div className="jt-section-head">
              <h2>Canvases</h2>
              {masterTicket && masterTicket.key && jiraBaseUrl && (
                <span className="jt-master-link">
                  Canvas index ticket:{' '}
                  <button
                    type="button"
                    className="jt-link-button"
                    onClick={() => router.open(buildBrowseUrl(jiraBaseUrl, masterTicket.key))}
                    title={`Open ${masterTicket.key} in Jira`}
                  >
                    {masterTicket.key}
                  </button>
                </span>
              )}
              <div className="jt-refresh-status">
                <span>{refreshing ? 'Updating…' : (cacheAt ? `Updated ${relativeAge(cacheAt)}` : '')}</span>
                <button
                  type="button"
                  className="jt-link-button"
                  disabled={refreshing}
                  onClick={() => load({ refresh: true })}
                >
                  Refresh
                </button>
              </div>
              <div className="jt-view-toggle" role="group" aria-label="View">
                <button
                  type="button"
                  className={`jt-button${view === 'cards' ? ' jt-button-primary' : ''}`}
                  onClick={() => switchView('cards')}
                >
                  Cards
                </button>
                <button
                  type="button"
                  className={`jt-button${view === 'table' ? ' jt-button-primary' : ''}`}
                  onClick={() => switchView('table')}
                >
                  List
                </button>
              </div>
            </div>

            {/* The action the view exists for, out of the filter row. */}
            <div className="jt-canvas-actions">
              {!viewArchived && (
                <button
                  type="button"
                  className="jt-button jt-button-primary"
                  onClick={() => setCreateOpen((current) => !current)}
                >
                  {createOpen ? 'Close' : 'New canvas'}
                </button>
              )}
              <span className="jt-muted">
                {viewArchived
                  ? 'Archived canvases keep their tickets and pages.'
                  : 'Create a canvas for a page or a project you are reviewing.'}
              </span>
            </div>

            <CanvasTutorial
              open={tutorialOpen}
              onToggle={onTutorialToggle}
              onCreate={startCreate}
            />

            <div className="jt-toolbar">
              <input
                className="jt-search"
                type="search"
                placeholder="Search by name or key…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              {ticketProjects.length > 0 && (
                <select
                  className="jt-input jt-project-filter"
                  aria-label="Filter by Jira project"
                  value={project}
                  onChange={(event) => setProject(event.target.value)}
                >
                  <option value="">All projects</option>
                  {ticketProjects.map((key) => (
                    <option key={key} value={key}>{key}</option>
                  ))}
                </select>
              )}
              <button
                type="button"
                className="jt-button"
                onClick={toggleArchivedView}
              >
                {viewArchived ? 'View active' : 'View archived'}
              </button>
            </div>

            {createOpen && !viewArchived && (
              <div id="canvas-create">
                <CreateCanvasPanel
                  projects={createProjects}
                  folders={folderNames}
                  defaultFolder={folder === '__unfiled__' ? '' : folder}
                  onCancel={() => setCreateOpen(false)}
                  onCreated={(data) => {
                    setCreateOpen(false);
                    const key = data && data.canvasKey;
                    const createdName = data && data.canvasName;
                    const createdFolder = (data && data.folder) || '';
                    setFolder(createdFolder);
                    setSearch('');
                    setProject('');
                    setViewArchived(false);
                    window.location.hash = '#/canvases';

                    // Show the new canvas before the refresh returns. The
                    // aggregate is patched server-side too; this keeps the
                    // interaction instant even on a cache miss.
                    if (key) {
                      const target = data.targetUrl || null;
                      const entry = {
                        canvasKey: key,
                        canvasName: createdName || key,
                        folder: createdFolder || null,
                        names: [createdName || key],
                        seedKey: data.key || (String(key).includes('-') ? key : null),
                        seedProject: data.projectKey || null,
                        ticketCount: 0,
                        openCount: 0,
                        urlCount: target ? 1 : 0,
                        urls: target ? [{ url: target, ticketCount: 0 }] : [],
                        targetUrl: target,
                        lastUpdated: null,
                        projectKeys: data.projectKey ? [data.projectKey] : [],
                        participants: [],
                        archived: false,
                        thumbnail: null,
                      };
                      setCanvases((current) => [
                        entry,
                        ...current.filter((canvas) => canvas.canvasKey !== key),
                      ]);
                      setCreatedKey(key);
                      setNotice(createdFolder
                        ? `Canvas ${createdName || key} created in ${createdFolder}. It is first in the list below.`
                        : `Canvas ${createdName || key} created. It is first in the list below.`);
                    }

                    // Reconcile counts, folders and projects behind the list.
                    load();
                  }}
                />
              </div>
            )}

            {route.key && !routedCanvas && !loading && (
              <div className="jt-banner jt-banner-error">
                That canvas is not available. <button type="button" className="jt-link-button" onClick={closeCanvas}>Show all canvases</button>
              </div>
            )}

            <div className="jt-canvases-layout">
              <nav className="jt-folder-rail" aria-label="Folders">
                {folderNames.length > 8 && (
                  <input
                    className="jt-input jt-folder-filter"
                    type="search"
                    placeholder="Filter folders…"
                    value={folderFilter}
                    onChange={(event) => setFolderFilter(event.target.value)}
                  />
                )}
                <button
                  type="button"
                  className={`jt-folder${folder === '' ? ' jt-folder-active' : ''}`}
                  onClick={() => setFolder('')}
                >
                  <FolderIcon open={folder === ''} />
                  <span className="jt-folder-name">All canvases</span>
                  <span className="jt-folder-count">{visibleCanvases.length}</span>
                </button>
                {unfiledCount > 0 && (
                  <button
                    type="button"
                    className={`jt-folder${folder === '__unfiled__' ? ' jt-folder-active' : ''}`}
                    onClick={() => setFolder('__unfiled__')}
                  >
                    <FolderIcon open={folder === '__unfiled__'} />
                    <span className="jt-folder-name">No folder</span>
                    <span className="jt-folder-count">{unfiledCount}</span>
                  </button>
                )}
                {shownFolders.map((name) => (
                  <div
                    key={name}
                    className={`jt-folder-item${folder === name ? ' jt-folder-item--active' : ''}`}
                  >
                    <button
                      type="button"
                      className="jt-folder"
                      onClick={() => setFolder(name)}
                      title={name}
                    >
                      <FolderIcon open={folder === name} />
                      <span className="jt-folder-name">{name}</span>
                      <span className="jt-folder-count">{folderCounts.get(name) || 0}</span>
                    </button>
                    {!viewArchived && (
                      <button
                        type="button"
                        className="jt-folder-delete"
                        title={`Delete the ${name} folder`}
                        aria-label={`Delete the ${name} folder`}
                        onClick={() => handleDeleteFolder(name)}
                      >
                        &times;
                      </button>
                    )}
                  </div>
                ))}

                {newFolderOpen ? (
                  <form className="jt-folder-new" onSubmit={handleCreateFolder}>
                    <input
                      className="jt-input"
                      type="text"
                      value={newFolderName}
                      maxLength={60}
                      placeholder="New folder"
                      onChange={(event) => setNewFolderName(event.target.value)}
                    />
                    <button
                      type="submit"
                      className="jt-button jt-button-primary"
                      disabled={folderBusy || !newFolderName.trim()}
                    >
                      {folderBusy ? '…' : 'Add'}
                    </button>
                    <button
                      type="button"
                      className="jt-button"
                      onClick={() => {
                        setNewFolderOpen(false);
                        setNewFolderName('');
                      }}
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    className="jt-folder jt-folder-add"
                    onClick={() => setNewFolderOpen(true)}
                  >
                    + New folder
                  </button>
                )}
                {folderError && <div className="jt-folder-error">{folderError}</div>}
              </nav>

              <div className="jt-canvases-content">
                {loading && visibleCanvases.length === 0 ? (
                  <div className="jt-empty">Loading canvases…</div>
                ) : visibleCanvases.length === 0 ? (
                  <div className="jt-empty">
                    {viewArchived
                      ? 'No archived canvases.'
                      : 'No canvases yet. Use New canvas above to make your first one.'}
                  </div>
                ) : filteredCanvases.length === 0 ? (
                  <div className="jt-empty">
                    <p>
                      {folder && folder !== '__unfiled__'
                        ? `No canvases in "${folder}".`
                        : 'No canvases match the current filters.'}
                    </p>
                    <div className="jt-empty-actions">
                      <button
                        type="button"
                        className="jt-button"
                        onClick={() => {
                          setFolder('');
                          setSearch('');
                          setProject('');
                        }}
                      >
                        Show all canvases
                      </button>
                      {!viewArchived && folder && folder !== '__unfiled__' && (
                        <button
                          type="button"
                          className="jt-button jt-button-danger"
                          onClick={() => handleDeleteFolder(folder)}
                        >
                          Delete folder
                        </button>
                      )}
                    </div>
                  </div>
                ) : view === 'cards' ? (
                  <CanvasCards
                    canvases={orderedCanvases}
                    archivedView={viewArchived}
                    jiraBaseUrl={jiraBaseUrl}
                    onOpenCanvas={openCanvas}
                    onOpenPage={openCanvasPage}
                    onOpenFields={openCanvasFields}
                    onOpenJira={handleOpenJira}
                    onArchive={handleArchiveCanvas}
                    onDelete={handleDeleteCanvas}
                    onSelectFolder={selectFolder}
                    onMove={setMoveCanvas}
                  />
                ) : (
                  <CanvasTable
                    canvases={orderedCanvases}
                    jiraBaseUrl={jiraBaseUrl}
                    onOpenCanvas={openCanvas}
                    onOpenPage={openCanvasPage}
                    onOpenFields={openCanvasFields}
                    onOpenJira={handleOpenJira}
                    onDelete={handleDeleteCanvas}
                    onArchive={handleArchiveCanvas}
                    archivedView={viewArchived}
                    onSelectFolder={selectFolder}
                    onMove={setMoveCanvas}
                  />
                )}
              </div>
            </div>
          </>
        )}
      </section>

      {bookmarkOpen && (
        <BookmarkScopeDrawer
          canvases={canvases}
          onClose={() => setBookmarkOpen(false)}
          onGenerated={(data) => {
            setBookmarkOpen(false);
            setModal({
              data: { ...data, canvasId: 'universal', canvasName: 'JiraTack Launcher' },
              scope: 'universal',
            });
          }}
        />
      )}

      {modal && (
        <BookmarkletModal data={modal.data} scope={modal.scope} onClose={() => setModal(null)} />
      )}

      {moveCanvas && (
        <MoveCanvasModal
          canvas={moveCanvas}
          folders={allFolderNames}
          onClose={() => setMoveCanvas(null)}
          onMoved={(result) => {
            const target = (result && result.folder) || null;
            if (moveCanvas) applyCanvasFolder(moveCanvas.canvasKey, target);
            if (target) rememberFolder(target);
            setMoveCanvas(null);
          }}
        />
      )}

      {confirm && (
        <ConfirmDialog
          title={confirm.title}
          message={confirm.message}
          confirmLabel={confirm.confirmLabel}
          destructive={confirm.destructive}
          onConfirm={confirmAction}
          onCancel={() => setConfirm(null)}
        />
      )}

      {guestMode && (
        <GuestLinkModal
          mode={guestMode}
          canvases={canvases.filter((canvas) => canvas.archived !== true)}
          defaultCanvas={routedCanvas
            ? routedCanvas.canvasKey
            : ((canvases.find((canvas) => canvas.archived !== true) || {}).canvasKey || null)}
          onClose={() => setGuestMode(null)}
        />
      )}
    </div>
  );
}
