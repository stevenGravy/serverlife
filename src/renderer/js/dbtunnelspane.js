import { state } from './state.js';
import { el, clear, fmtDuration } from './util.js';
import { confirm, modal } from './ui.js';

/** The same per-engine mark sidebar.js's dbRow() draws — duplicated rather than a static import of all of sidebar.js for one lookup table. */
const DB_ENGINE_ICON = {
  postgres: '🐘', cockroachdb: '🐘', mysql: '🐬', mariadb: '🐬',
  mongodb: '🍃', redis: '🟥', sqlserver: '🪟', snowflake: '❄️',
  dynamodb: '🗄️', cassandra: '👁️', elasticsearch: '🔍', opensearch: '🔍',
  clickhouse: '🏠',
};
function dbEngineIcon(protocol) { return DB_ENGINE_ICON[protocol] || '🗄️'; }

/**
 * Every open database tunnel — and, with "Only tunnels" off, every database
 * with its own cert login (`tsh db login`, no tunnel needed) too — in one
 * searchable table instead of a dialog per database. Clicking a tunnel row
 * still opens the detail dialog (sidebar.js's openTunnelDialog, via
 * openDetailFor() below); a cert-only row's own actions log in or open a
 * tunnel for it directly.
 *
 * One pane total, not per-cluster — a tunnel or a cert login is already
 * proxy-qualified in its own row, so there is nothing a second pane would
 * separate out.
 */
let livePaneId = null;
let pollTimer = null;

/** paneId -> { filter, onlyTunnels }. The toolbar's own state, kept across polls so typing or the toggle is never interrupted. */
const views = new Map();
/** paneId -> the rows the last successful poll actually saw — what the search box re-filters without a round trip, and what "Stop all" acts on. */
const lastRows = new Map();

export async function openDbTunnelsPane() {
  if (livePaneId) {
    const pane = state.getPane(livePaneId);
    if (pane) {
      state.setActivePane(pane.id);
      render(pane);
      return pane;
    }
    livePaneId = null;
  }
  const sessions = await import('./sessions.js');
  const pane = await sessions.openDbTunnelsTab('DB Tunnels');
  if (!pane) return undefined;
  livePaneId = pane.id;
  startPolling();
  render(pane);
  return pane;
}

/** Redraw the pane if it is open — called off the same 5s tick dbproxy status already polls on (sidebar.js's ensureTunnelPolling). */
export function refreshDbTunnelsPane() {
  if (!livePaneId) return;
  const pane = state.getPane(livePaneId);
  if (!pane) { stopPolling(); livePaneId = null; return; }
  render(pane);
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(() => refreshDbTunnelsPane(), 5000);
}
function stopPolling() {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

export function isDbTunnelsPane(paneId) { return paneId === livePaneId; }
export function forgetDbTunnelsPane(paneId) {
  views.delete(paneId);
  lastRows.delete(paneId);
  if (paneId !== livePaneId) return;
  livePaneId = null;
  stopPolling();
}

/** Open sidebar.js's own tunnel dialog for one tunnel row — the row's own "Details…" click. */
async function openDetailFor(t) {
  const sidebar = await import('./sidebar.js');
  const d = { name: t.resourceName, protocol: t.protocol || '' };
  const profile = { proxy: t.proxy, cluster: t.cluster, homeDir: t.home || null };
  await sidebar.openTunnelDialogForStatus(d, profile, t);
}

/** A non-tunnel row's own Login/Connect/Test — sidebar.js's real thing, not a copy of it. */
async function activateRow(t, mode, dbUser, dbNameParam) {
  const sidebar = await import('./sidebar.js');
  const d = { name: t.resourceName, protocol: t.protocol || '' };
  const profile = { proxy: t.proxy, cluster: t.cluster, homeDir: t.home || null };
  const user = dbUser ?? t.dbUser;
  const name = dbNameParam ?? t.dbNameParam;
  if (mode === 'login') return sidebar.loginToDb(d, profile, { dbUser: user, dbNameParam: name });
  if (mode === 'certs') return sidebar.createDbCerts(d, profile, { dbUser: user, dbNameParam: name });
  if (mode === 'test') {
    if (!user) return;
    const ref = { name: t.resourceName, protocol: t.protocol, proxy: t.proxy };
    const r = await window.api.db.test(ref, { dbUser: user, dbNameParam: name, home: t.home || null }).catch((err) => ({ ok: false, error: err.message }));
    return r;
  }
  return sidebar.connectDb(d, profile, user, name);
}

function stopRef(t) {
  return [{ name: t.resourceName, proxy: t.proxy }, { dbUser: t.dbUser, dbNameParam: t.dbNameParam, home: t.home || null }];
}

async function stopOne(t) {
  await window.api.db.stop(...stopRef(t));
  refreshDbTunnelsPane();
}

async function stopAll(tunnels) {
  const live = tunnels.filter((t) => t.kind === 'tunnel');
  if (!live.length) return;
  const ok = await confirm({
    title: `Stop ${live.length} tunnel${live.length === 1 ? '' : 's'}?`,
    message: live.map((t) => `${t.resourceName} (${t.dbUser})`).join(', '),
  });
  if (!ok) return;
  for (const t of live) {
    await window.api.db.stop(...stopRef(t));
  }
  refreshDbTunnelsPane();
}

function matchesFilter(t, q) {
  if (!q) return true;
  const hay = `${t.resourceName} ${t.dbUser} ${t.dbNameParam || ''} ${t.proxy || ''} ${t.protocol || ''} ${t.cluster || ''}`.toLowerCase();
  return hay.includes(q.toLowerCase());
}

/**
 * A non-tunnel row's connection details — editable, testable, and (once a
 * saved login exists for whatever's typed) removable — the same things a
 * database's own sidebar row already offers, just reachable from the one
 * place that now lists every database, not only the ones with a tunnel or
 * a cert already.
 */
export async function openRowDetail(t) {
  const sidebar = await import('./sidebar.js');
  const key = sidebar.dbUserKey({ name: t.resourceName }, { proxy: t.proxy });
  const copyBtn = (v) => el('button', {
    class: 'icon-btn sm', text: '⧉', title: 'Copy',
    onClick: () => { window.api.clipboard.write(String(v)); }
  });
  const userInput = el('input', {
    type: 'text', value: t.dbUser || '', placeholder: 'db user (required)',
    style: 'width:140px;font-size:12px;padding:4px 8px;border-radius:var(--radius);'
      + 'border:1px solid var(--border);background:var(--panel-2);color:var(--text)',
  });
  const nameInput = el('input', {
    type: 'text', value: t.dbNameParam || '', placeholder: 'db name (optional)',
    style: 'width:140px;font-size:12px;padding:4px 8px;border-radius:var(--radius);'
      + 'border:1px solid var(--border);background:var(--panel-2);color:var(--text)',
  });
  const verdict = el('div', { style: 'margin:8px 0;min-height:18px' });
  const setVerdict = (text, ok) => { verdict.textContent = text; verdict.style.color = ok ? 'var(--green)' : 'var(--red)'; };
  const savedList = () => sidebar.savedLoginsFor(key);
  const savedBox = el('div', { style: 'margin-top:10px' });
  const renderSaved = () => {
    clear(savedBox);
    const saved = savedList();
    if (!saved.length) { savedBox.append(el('div', { class: 'hint', text: 'No saved logins for this database yet.' })); return; }
    savedBox.append(...saved.map((l) => el('div', { class: 'wp-row' },
      el('span', { class: 'wp-k', text: l.label }),
      el('span', { class: 'wp-v', text: `${l.dbUser}${l.dbName ? ' / ' + l.dbName : ''}` }),
      el('button', {
        class: 'icon-btn sm', text: '✎', title: 'Use this login',
        onClick: () => { userInput.value = l.dbUser || ''; nameInput.value = l.dbName || ''; },
      }),
      el('button', {
        class: 'icon-btn sm', text: '⌦', title: 'Remove this saved login',
        onClick: async () => { await sidebar.removeSavedLogin(key, l.id); renderSaved(); },
      }))));
  };
  renderSaved();
  const rows = [
    ['Database', t.resourceName], ['Protocol', t.protocol || ''],
    ['Cluster', t.cluster || ''], ['Proxy', t.proxy || ''],
  ].filter(([, v]) => v);
  const table = el('div', { class: 'watch-profile' },
    ...rows.map(([k, v]) => el('div', { class: 'wp-row' }, el('span', { class: 'wp-k', text: k }), el('span', { class: 'wp-v', text: v }))));
  // `t.route` is only set once `tsh db login` has actually written local
  // certs for this database (dbproxy.js's activeRoutes()) — the paths a
  // GUI client needs pointed at it, not anything this pane invents.
  const certRows = [
    ['CA', t.route?.ca], ['Cert', t.route?.cert], ['Key', t.route?.key],
  ].filter(([, v]) => v);
  const certTable = certRows.length
    ? el('div', { class: 'watch-profile', style: 'margin-top:10px' },
      el('div', { class: 'hint', text: 'Local cert files (tsh db login already wrote these)' }),
      ...certRows.map(([k, v]) => el('div', { class: 'wp-row' },
        el('span', { class: 'wp-k', text: k }),
        el('span', { class: 'wp-v', style: 'font-family:monospace;font-size:11px', text: v }),
        copyBtn(v))))
    : null;
  modal({
    title: `${t.resourceName} — connection details`,
    subtitle: t.cluster || t.proxy,
    width: 'min(560px, 94vw)',
    render: (b) => b.append(table,
      certTable,
      el('div', { style: 'display:flex;gap:8px;margin-top:10px;align-items:center' }, userInput, nameInput),
      verdict,
      el('div', { class: 'hint', text: 'Saved logins for this database' }),
      savedBox),
    buttons: [
      { label: 'Close', value: null },
      {
        label: 'Connect',
        title: 'Works for any client, on every protocol — the one action that always applies',
        onClick: ({ close }) => { close(null); activateRow(t, 'tunnel', userInput.value.trim(), nameInput.value.trim()); },
      },
      {
        label: 'Save as login…',
        onClick: async () => {
          if (!userInput.value.trim()) return setVerdict('Enter a database user first', false);
          const { prompt } = await import('./ui.js');
          const label = await prompt({ title: 'Save this login', label: 'Label', value: userInput.value.trim() });
          if (label === null) return;
          await sidebar.addSavedLogin(key, { dbUser: userInput.value.trim(), dbName: nameInput.value.trim(), label: label.trim(), profile: { proxy: t.proxy, homeDir: t.home } });
          renderSaved();
        },
      },
      {
        label: 'Test',
        onClick: async () => {
          const r = await activateRow(t, 'test', userInput.value.trim(), nameInput.value.trim());
          if (!r) return setVerdict('Enter a database user first', false);
          setVerdict(r.ok ? `Healthy — answers as ${r.currentUser}${r.database ? `, in ${r.database}` : ''}` : (r.error || 'Failed'), r.ok);
        },
      },
      { label: 'Login', class: 'primary-btn', autofocus: true, onClick: ({ close }) => { close(null); activateRow(t, 'login', userInput.value.trim(), nameInput.value.trim()); } },
    ],
  });
}

const STATUS_TAG = {
  cert: { title: 'tsh db login — no tunnel open', text: '🔑 cert only' },
  plain: { title: 'Not connected — no tunnel, no saved cert', text: '— not connected' },
};

function row(t) {
  const tunnel = t.kind === 'tunnel';
  const since = tunnel ? Math.max(0, Date.now() - t.startedAt) : null;
  const userName = t.dbUser ? t.dbUser + (t.dbNameParam ? ' / ' + t.dbNameParam : '') : '(no user set)';
  const cols = [
    el('span', { class: 'gico', title: t.protocol || 'database', text: dbEngineIcon(t.protocol) }),
    el('span', { class: 'sb-item-label', text: t.resourceName }),
    el('span', { class: 'hint', text: userName }),
    el('span', { class: 'hint', text: t.cluster || t.proxy || '' }),
    tunnel
      ? el('span', { class: 'tag live', text: `⚡ :${t.port} (${fmtDuration(since)})` })
      : el('span', { class: 'tag', title: STATUS_TAG[t.kind].title, text: STATUS_TAG[t.kind].text }),
    el('span', { style: 'display:flex;gap:6px;justify-content:flex-end' },
      tunnel
        ? [
          el('button', {
            class: 'ghost-btn sm', text: 'Login',
            title: 'Open a real psql/mysql/etc. session on this tunnel directly, no detour through Details',
            onClick: (e) => { e.stopPropagation(); activateRow(t, 'login'); },
          }),
          el('button', { class: 'ghost-btn sm', text: 'Details…', onClick: (e) => { e.stopPropagation(); openDetailFor(t); } }),
          el('button', { class: 'ghost-btn sm danger-btn', text: 'Stop', onClick: (e) => { e.stopPropagation(); stopOne(t); } }),
        ]
        : [
          t.dbUser
            ? el('button', {
              class: 'ghost-btn sm', text: 'Login',
              title: 'Open a real psql/mysql/etc. session directly, no detour through Details',
              onClick: (e) => { e.stopPropagation(); activateRow(t, 'login'); },
            })
            : null,
          el('button', { class: 'ghost-btn sm', text: 'Details…', onClick: (e) => { e.stopPropagation(); openRowDetail(t); } }),
        ]),
  ];
  const r = el('div', { class: 'db-tunnels-row', style: 'cursor:pointer' }, ...cols);
  r.addEventListener('click', () => (tunnel ? openDetailFor(t) : openRowDetail(t)));
  return r;
}

/**
 * Redraws the list only — never the toolbar above it (the search box keeps
 * focus and its caret across every poll tick), and only when what it would
 * draw actually differs from last time. Without that second check, a poll
 * that finds nothing new still tore the whole list down and rebuilt it
 * every 5 seconds, which is the "flashing" a list that is not changing has
 * no business doing.
 */
function renderList(pane, view, rows) {
  const body = pane.dbTunnelsHost?.querySelector('.db-tunnels-body');
  if (!body) return;
  const q = view.filter.trim();
  const shown = rows
    .filter((t) => !view.onlyTunnels || t.kind === 'tunnel')
    .filter((t) => matchesFilter(t, q));
  const snapshot = JSON.stringify(shown);
  if (body.dataset.snapshot === snapshot) return;
  body.dataset.snapshot = snapshot;
  clear(body);
  if (!rows.length) {
    body.append(el('div', { class: 'sb-empty', text: 'No open database tunnels. Connect, Login, or activate a saved profile to see them here.' }));
    return;
  }
  if (!shown.length) {
    body.append(el('div', { class: 'sb-empty', text: q ? `No rows match "${q}".` : 'No tunnels open — turn off "Only tunnels" to see every database you can reach.' }));
    return;
  }
  const head = el('div', { class: 'db-tunnels-row db-tunnels-head' },
    el('span', {}), el('span', { text: 'Database' }), el('span', { text: 'User / DB' }),
    el('span', { text: 'Cluster' }), el('span', { text: 'Status' }), el('span', {}));
  body.append(el('div', { class: 'db-tunnels-table' }, head, ...shown.map((t) => row(t))));
}

async function collectRows(onlyTunnels) {
  const tunnels = (await window.api.db.proxyStatus().catch(() => [])).map((t) => ({ kind: 'tunnel', ...t }));
  if (onlyTunnels) return tunnels;
  const tunnelKeys = new Set(tunnels.map((t) => `${t.proxy}\u0000${t.resourceName}\u0000${t.dbUser}`));
  const profiles = (state.teleportProfiles || []).filter((p) => !p.expired);
  const sidebar = await import('./sidebar.js');
  const lists = await Promise.all(profiles.map((p) => window.api.db.list({ proxy: p.proxy })
    .then((dbs) => ({ p, dbs })).catch(() => ({ p, dbs: [] }))));
  const others = [];
  for (const { p, dbs } of lists) {
    for (const d of dbs) {
      // `d.route` is dbproxy.js's own name for an existing `tsh db login`.
      // Every database gets a row here, not only ones with a cert — the
      // same resolved default (a saved login, a route, the sole allowed
      // user) a sidebar row would show, so "Only tunnels" off is a real
      // "every database I can see" list, not just the ones already touched.
      const def = sidebar.defaultsFor(d, p);
      if (def.user && tunnelKeys.has(`${p.proxy}\u0000${d.name}\u0000${def.user}`)) continue;
      others.push({
        kind: d.route?.user ? 'cert' : 'plain',
        resourceName: d.name, protocol: d.protocol, allowedUsers: d.allowedUsers || [],
        dbUser: def.user, dbNameParam: def.name,
        proxy: p.proxy, cluster: p.cluster, home: p.homeDir,
        route: d.route || null,
      });
    }
  }
  return [...tunnels, ...others];
}

function toolbar(pane, view) {
  const input = el('input', {
    type: 'text', placeholder: 'Search database, user, cluster…', value: view.filter,
    style: 'flex:1 1 auto;font-size:12px;padding:4px 8px;border-radius:var(--radius);'
      + 'border:1px solid var(--border);background:var(--panel-2);color:var(--text)',
  });
  input.addEventListener('input', () => {
    view.filter = input.value;
    renderList(pane, view, lastRows.get(pane.id) || []);
  });
  const onlyTunnelsLabel = el('label', { class: 'check', style: 'font-size:12px;white-space:nowrap' });
  const onlyTunnelsBox = el('input', { type: 'checkbox' });
  onlyTunnelsBox.checked = view.onlyTunnels;
  onlyTunnelsLabel.append(onlyTunnelsBox, el('span', { text: 'Only tunnels' }));
  onlyTunnelsBox.addEventListener('change', async () => {
    view.onlyTunnels = onlyTunnelsBox.checked;
    const rows = await collectRows(view.onlyTunnels);
    lastRows.set(pane.id, rows);
    renderList(pane, view, rows);
  });
  const stopAllBtn = el('button', {
    class: 'ghost-btn sm danger-btn', text: 'Stop all',
    title: 'Stop every tunnel currently shown here (filtered or not)',
    onClick: () => stopAll(lastRows.get(pane.id) || []),
  });
  const profilesBtn = el('button', {
    class: 'ghost-btn sm', text: 'Profiles…',
    title: 'Saved database profiles — where "Save as profile…" put the one you just saved',
    onClick: async () => { const m = await import('./sidebar.js'); m.openDbProfilesDialog(); },
  });
  return el('div', { class: 'db-tunnels-toolbar', style: 'display:flex;gap:8px;align-items:center;padding:6px 8px' },
    input, onlyTunnelsLabel, stopAllBtn, profilesBtn);
}

async function render(pane) {
  const host = pane.dbTunnelsHost;
  if (!host) return;
  let view = views.get(pane.id);
  if (!view) { view = { filter: '', onlyTunnels: true }; views.set(pane.id, view); }
  if (!host.querySelector('.db-tunnels-toolbar')) {
    clear(host);
    host.append(toolbar(pane, view), el('div', { class: 'db-tunnels-body' }));
  }
  const rows = await collectRows(view.onlyTunnels);
  // The pane may have outlived the request — closed, or no longer this pane.
  if (!livePaneId || state.getPane(livePaneId) !== pane) return;
  lastRows.set(pane.id, rows);
  renderList(pane, view, rows);
}
