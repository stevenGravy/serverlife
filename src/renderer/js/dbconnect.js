/**
 * The decisions behind a database row's Test/Connect, kept apart from the
 * DOM so they can be tested: which db user and name to start with, the URL
 * of an open tunnel, and the CLI client command that points at it.
 */

/**
 * The one user Teleport lets you connect as here, if there is only one.
 *
 * `tsh db ls` reports the role's `db_users` grant list, which is often a
 * wildcard and so is no account directory — but when it is a single, literal
 * name it is the only answer Teleport will accept, not a guess. An
 * auto-provisioned database always looks like this: the user is your own
 * Teleport username.
 */
export function soleAllowedUser(allowedUsers) {
  const names = [...new Set((allowedUsers || []).map((u) => String(u || '').trim()).filter(Boolean))];
  if (names.length !== 1) return '';
  const [only] = names;
  // `*`, a glob, or a `^regex$` from the role: a pattern, not a name.
  return /[*?]|^\^|\$$/.test(only) ? '' : only;
}

/**
 * What a row's db user and db name fields start as, and where each came
 * from. Your own saved choice wins; then the route of an earlier
 * `tsh db login` (user and database both); then, for the user, the one
 * Teleport allows, and for the name, the database a Test or Connect
 * actually landed in this run (`seen`, from the server).
 */
/**
 * Postgres (and CockroachDB, which speaks its wire protocol) refuse a
 * connection with no database named at all, falling back to one with the
 * same name as the connecting user — which, unlike MySQL/Mongo, usually
 * doesn't exist, so a blank name here isn't "unset", it's a connection
 * that's actually going to fail. `postgres` always exists.
 */
function needsADefaultName(protocol) { return protocol === 'postgres' || protocol === 'cockroachdb'; }

export function dbDefaults(d, saved = {}, seen = {}) {
  const route = d?.route || {};
  const only = soleAllowedUser(d?.allowedUsers);
  const pick = (...choices) => choices.find(([v]) => v) || ['', ''];
  const [user, userFrom] = pick([saved.user, 'saved'], [route.user, 'route'], [only, 'only']);
  const [name, nameFrom] = pick(
    [saved.name, 'saved'], [route.database, 'route'], [seen.database, 'server'],
    [needsADefaultName(d?.protocol) ? 'postgres' : '', 'default'],
  );
  return { user, name, userFrom, nameFrom };
}

/**
 * db user/name/proxy/home, with saved logins layered above `dbDefaults()`'s
 * own chain: the preferred one (starred deliberately, `dbPreferredLogin`)
 * wins outright; with none preferred, the most recently saved login; only
 * with no saved logins at all does `dbDefaults()`'s own saved-field/route/
 * sole-allowed-user/server chain run, which never names a proxy or home —
 * a saved login is the only way to pin either.
 */
export function resolveDbLogin(d, { savedLogins = [], preferredId = '', saved = {}, seen = {} } = {}) {
  const preferred = preferredId ? savedLogins.find((l) => l.id === preferredId) : null;
  const pick = preferred || (savedLogins.length ? savedLogins[savedLogins.length - 1] : null);
  if (pick) {
    return {
      user: pick.dbUser || '', name: pick.dbName || '',
      userFrom: preferred ? 'preferred' : 'saved-login', nameFrom: preferred ? 'preferred' : 'saved-login',
      proxy: pick.proxy || '', home: pick.home || '', loginId: pick.id,
    };
  }
  return { ...dbDefaults(d, saved, seen), proxy: '', home: '', loginId: '' };
}

const HOST = '127.0.0.1';
const enc = (s) => encodeURIComponent(String(s || ''));

/** A URL any client can be pointed at, for the protocols that have one. */
export function tunnelUrl(protocol, { port, user, name } = {}) {
  if (!port) return '';
  const path = name ? `/${enc(name)}` : '';
  switch (protocol) {
    case 'postgres':
    case 'cockroachdb':
      return `postgres://${user ? `${enc(user)}@` : ''}${HOST}:${port}${path}`;
    case 'mysql':
      return `mysql://${user ? `${enc(user)}@` : ''}${HOST}:${port}${path}`;
    case 'mongodb':
      return `mongodb://${HOST}:${port}${path}`;
    case 'redis':
      return `redis://${HOST}:${port}`;
    default:
      return '';
  }
}

/**
 * The CLI client to open on a tunnel: which tool, and its argv. `bins` is
 * `db:binStatus` — the tool's real path, keg-only Homebrew installs
 * included, which a bare name on PATH would miss. Null when there is no
 * client for this protocol, or it is not installed.
 */
export function tunnelClient(protocol, { port, user, name } = {}, bins = {}) {
  if (!port) return null;
  const tool = {
    postgres: 'psql', cockroachdb: 'psql', mysql: 'mysql', mongodb: 'mongosh', redis: 'redis-cli',
  }[protocol];
  if (!tool || !bins[tool]?.found) return null;
  let args;
  switch (tool) {
    case 'psql':
      args = [tunnelUrl(protocol, { port, user, name })];
      break;
    case 'mysql':
      args = [`--host=${HOST}`, `--port=${port}`, '--protocol=TCP',
        ...(user ? [`--user=${user}`] : []), ...(name ? [`--database=${name}`] : [])];
      break;
    case 'mongosh':
      args = [tunnelUrl(protocol, { port, name })];
      break;
    default:
      args = ['-h', HOST, '-p', String(port)];
  }
  return { tool, command: bins[tool].path, args };
}

export const TUNNEL_HOST = HOST;
