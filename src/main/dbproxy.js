'use strict';
/**
 * Database connections from Teleport.
 *
 * `tsh proxy db --tunnel` starts a local, unauthenticated TCP listener that
 * only that process answers — no DB password, ever, because Teleport's own
 * mTLS cert already proved who is connecting and as which database user
 * ("Started authenticated tunnel ... on 127.0.0.1:<port>", confirmed
 * directly against a real cluster). Everything downstream — the query
 * runner, a schema browser, an exported DBeaver/pgAdmin/DataGrip
 * connection — just points at `localhost:<port>`.
 *
 * One proxy is kept alive per (resource, db user, db name) combination —
 * tsh ties those to the tunnel at start time, so a different combination
 * needs its own process — and torn down with the app, the same shape
 * `awsproxy.js` already uses for AWS.
 */

const { spawn, execFile } = require('child_process');
const teleport = require('./teleport');

/** key -> { child, port, command, startedAt, resourceName, dbUser, dbNameParam, proxy } */
const running = new Map();

function keyFor(resourceName, dbUser, dbNameParam, proxy, home) {
  return `${proxy || ''}\u0001${resourceName}\u0001${dbUser || ''}\u0001${dbNameParam || ''}\u0001${home || ''}`;
}

// eslint-disable-next-line no-control-regex
function stripAnsi(s) { return String(s).replace(/\x1b\[[0-9;]*m/g, ''); }

// "Started authenticated tunnel for the PostgreSQL database "x" in cluster "y" on 127.0.0.1:64449."
const LISTENING_RE = /Started authenticated tunnel[^\n]*? on [^\s:]+:(\d+)\./i;

/**
 * What tsh printed when the tunnel came up: the port, and the client command
 * it suggests underneath ("  $ psql postgres://u%40x@localhost:61402/dvdrental").
 * That command is tsh's own, per protocol, already carrying the database the
 * route resolved to, so it is shown as-is instead of rebuilt here.
 */
function parseTunnelOutput(text) {
  const plain = stripAnsi(text);
  const m = LISTENING_RE.exec(plain);
  const port = m ? Number(m[1]) : null;
  const after = m ? plain.slice(m.index + m[0].length) : '';
  const cmd = /^[ \t]*\$[ \t]+(\S.*?)[ \t]*$/m.exec(after);
  return { port, command: cmd ? cmd[1] : '' };
}

/**
 * Start (or reuse) a local tunnel for one database. Resolves once tsh has
 * printed the port it bound, with the client command it suggested when that
 * follows quickly (it is printed in the same burst, but not promised to be).
 */
/**
 * One spawn of `tsh proxy db --tunnel` on a specific port (0 for "tsh
 * picks"). Factored out of `ensure()` so a remembered port that turns out
 * to be taken (another process, a stale tunnel from a crashed run) can
 * retry once on a random one instead of failing outright.
 */
function spawnTunnel(resourceName, { proxy, dbUser, dbNameParam, dbRoles, cluster, home, port } = {}) {
  const args = [];
  if (proxy) args.push('--proxy=' + proxy);
  args.push('proxy', 'db', '--tunnel', '--port=' + (port || 0), '--db-user=' + dbUser);
  if (dbNameParam) args.push('--db-name=' + dbNameParam);
  if (dbRoles) args.push('--db-roles=' + dbRoles);
  if (cluster) args.push('--cluster=' + cluster);
  args.push(resourceName);

  return new Promise((resolve, reject) => {
    // `home` is a saved login's own pin (Phase 2: several tsh homes can be
    // logged into the same proxy under different identities) — falls back
    // to homeForProxy()'s single-home-per-proxy guess exactly as before
    // when a login carries none.
    const child = spawn(teleport.findTsh(), args, {
      env: teleport.tshEnv(home || teleport.homeForProxy(proxy), proxy),
    });
    require('./helpers').track(child, 'tsh proxy db');

    let out = '';
    let settled = false;
    let graceTimer = null;
    const done = (err, boundPort, command = '', retryable = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      if (err) {
        try { child.kill(); } catch { /* the process may already have exited */ }
        err.retryable = retryable;
        reject(err);
      } else {
        resolve({ child, port: boundPort, command });
      }
    };

    const timer = setTimeout(() => {
      done(new Error(`Timed out waiting for "tsh proxy db --tunnel ${resourceName}".`));
    }, 30000);

    const scan = (chunk) => {
      out += chunk;
      const { port: boundPort, command } = parseTunnelOutput(out);
      if (!boundPort) return;
      if (command) return done(null, boundPort, command);
      // Listening already; give the suggested command a moment to follow.
      if (!graceTimer) graceTimer = setTimeout(() => done(null, boundPort, parseTunnelOutput(out).command), 1500);
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', scan);
    child.stderr.on('data', scan);

    child.on('error', (e) => done(new Error(`Could not run tsh: ${e.message}`)));
    child.on('exit', (code) => {
      if (settled) return;
      const text = stripAnsi(out).trim();
      // The usual causes, named instead of left as a bare exit code.
      if (/not logged|please login|certificate has expired/i.test(text)) {
        done(new Error(`Not logged in. Run: tsh login${proxy ? ' --proxy=' + proxy : ''}`));
      } else if (/please provide the database name/i.test(text)) {
        done(new Error(text.split('\n').filter(Boolean).pop()));
      } else if (port && /address already in use|bind:/i.test(text)) {
        // The remembered port specifically, not a port tsh picked itself —
        // only then is a retry on a random one the right call rather than
        // masking a real failure.
        done(new Error(text.split('\n').filter(Boolean).pop() || `tsh proxy db exited with code ${code}`), null, '', true);
      } else {
        done(new Error(text.split('\n').filter(Boolean).pop() || `tsh proxy db exited with code ${code}`));
      }
    });
  });
}

async function ensure(resourceName, { proxy, dbUser, dbNameParam, dbRoles, cluster, home, preferredPort, protocol } = {}) {
  if (!resourceName) throw new Error('No database to connect to.');
  if (!dbUser) throw new Error('No database user to connect as.');
  const key = keyFor(resourceName, dbUser, dbNameParam, proxy, home);
  const existing = running.get(key);
  // `fresh: false` — a test() call on an already-open tunnel must not close
  // a connection Connect/Login opened on purpose just because Test also
  // ran against it.
  if (existing && !existing.child.killed) return { port: existing.port, command: existing.command || '', fresh: false };

  const opts = { proxy, dbUser, dbNameParam, dbRoles, cluster, home };
  let result;
  try {
    result = await spawnTunnel(resourceName, { ...opts, port: preferredPort });
  } catch (e) {
    if (!e.retryable) throw e;
    result = await spawnTunnel(resourceName, opts);
  }
  const { child, port, command } = result;
  // `cluster`/`protocol` are carried only for status() — a "DB Tunnels"
  // pane listing every open tunnel has to reconstruct enough of a database
  // object to open the same detail dialog a row's own "tunnel live" tag
  // does, and neither is part of the key a second ensure() call matches on.
  running.set(key, { child, port, command, startedAt: Date.now(), resourceName, dbUser, dbNameParam, proxy, home, cluster, protocol });
  child.on('exit', () => {
    // Only this child's own entry — a replacement started under the same
    // key after this one was stopped must not be dropped by its exit.
    if (running.get(key)?.child === child) running.delete(key);
  });
  return { port, command, fresh: true };
}

function stop(resourceName, { dbUser, dbNameParam, proxy, home } = {}) {
  const key = keyFor(resourceName, dbUser, dbNameParam, proxy, home);
  const r = running.get(key);
  if (!r) return false;
  try { r.child.kill(); } catch { /* the process may already have exited */ }
  running.delete(key);
  return true;
}

function stopAll() {
  for (const r of running.values()) {
    try { r.child.kill(); } catch { /* the process may already have exited */ }
  }
  running.clear();
}

function status() {
  return [...running.values()].map((r) => ({
    resourceName: r.resourceName, dbUser: r.dbUser, dbNameParam: r.dbNameParam, proxy: r.proxy, home: r.home || null,
    cluster: r.cluster || null, protocol: r.protocol || '',
    port: r.port, command: r.command || '', startedAt: r.startedAt,
  }));
}

/** `corp.example.com:443`, `https://corp.example.com` → `corp.example.com`. */
const bare = (p) => String(p || '').trim().toLowerCase()
  .replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/\/.*$/, '').replace(/:443$/, '');

/**
 * A tsh JSON answer about one cluster. TELEPORT_PROXY is pinned to that
 * cluster: one inherited from the shell that launched the app (a
 * `TELEPORT_PROXY=other.example.com` export) makes `tsh --proxy=X status`
 * report X's login under the *other* cluster's URL — confirmed live — and
 * the match below then finds nothing.
 */
function tshJson(proxy, args) {
  return new Promise((resolve) => {
    execFile(teleport.findTsh(), ['--proxy=' + proxy, ...args], {
      timeout: 10000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...teleport.tshEnv(teleport.homeForProxy(proxy), proxy), TELEPORT_PROXY: proxy },
    }, (err, stdout) => {
      try { resolve(err ? null : JSON.parse(String(stdout || ''))); } catch { resolve(null); }
    });
  });
}

/**
 * The databases this cluster's login already has a route for — a `tsh db
 * login` done earlier, by hand or by another tool — and the user and
 * database that route names (`tsh db config`). Those are the one honest
 * source for a database name: Teleport's role `db_names` never reaches tsh's
 * database list.
 */
async function activeRoutes(proxy, names) {
  if (!proxy || !names.length) return new Map();
  const data = await tshJson(proxy, ['status', '--format=json']);
  const profile = [data?.active, ...(data?.profiles || [])]
    .find((p) => p && bare(p.profile_url || p.proxy) === bare(proxy));
  const wanted = (profile?.databases || []).filter((n) => names.includes(n)).slice(0, 10);
  const routes = await Promise.all(wanted.map(async (name) => {
    const c = await tshJson(proxy, ['db', 'config', '--format=json', name]);
    return [name, c ? {
      user: c.user || '', database: c.database || '', ca: c.ca || '', cert: c.cert || '', key: c.key || '',
    } : null];
  }));
  return new Map(routes.filter(([, v]) => v && (v.user || v.database)));
}

/** Every Teleport database this profile can see — `tsh db ls --format json`. */
async function listDatabases({ proxy } = {}) {
  const args = [];
  if (proxy) args.push('--proxy=' + proxy);
  args.push('db', 'ls', '--format=json');
  const r = await teleport.run(args, { timeout: 15000 });
  if (!r.ok) throw new Error(stripAnsi(r.stderr || r.stdout || 'tsh db ls failed').trim().split('\n').pop());
  let raw;
  try { raw = JSON.parse(r.stdout || '[]'); } catch { throw new Error('Unreadable database list from tsh.'); }
  const dbs = (raw || []).map((d) => ({
    name: d.metadata?.name,
    description: d.metadata?.description || '',
    protocol: d.spec?.protocol || '',
    uri: d.spec?.uri || '',
    labels: d.metadata?.labels || {},
    allowedUsers: d.users?.allowed || [],
    dbRoles: d.database_roles || [],
  }));
  // A route is a convenience on top of the list, never a reason to lose it.
  const routes = await activeRoutes(proxy, dbs.map((d) => d.name)).catch(() => new Map());
  for (const d of dbs) d.route = routes.get(d.name) || null;
  return dbs;
}

/**
 * `tsh db login` — writes and caches local TLS certs for this database in
 * tsh's own profile, rather than opening anything that stays running. This
 * is the step behind a GUI client already pointed at tsh's cert store, or
 * the "route" `defaultsFor()` reads back from an earlier login — distinct
 * from `ensure()`'s tunnel (which stays open) and from a real client
 * session (which this never opens).
 */
async function login(resourceName, { proxy, dbUser, dbNameParam, cluster, home } = {}) {
  if (!resourceName) throw new Error('No database to log in to.');
  if (!dbUser) throw new Error('No database user to log in as.');
  const args = [];
  if (proxy) args.push('--proxy=' + proxy);
  args.push('db', 'login', '--db-user=' + dbUser);
  if (dbNameParam) args.push('--db-name=' + dbNameParam);
  if (cluster) args.push('--cluster=' + cluster);
  args.push(resourceName);
  const r = await teleport.run(args, { timeout: 20000, home });
  if (!r.ok) throw new Error(stripAnsi(r.stderr || r.stdout || 'tsh db login failed').trim().split('\n').filter(Boolean).pop());
  return { ok: true, output: stripAnsi(r.stdout || '').trim() };
}

module.exports = { ensure, stop, stopAll, status, listDatabases, login, parseTunnelOutput };
