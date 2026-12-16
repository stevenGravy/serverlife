import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { soleAllowedUser, dbDefaults, resolveDbLogin, tunnelUrl, tunnelClient } from '../src/renderer/js/dbconnect.js';

const require_ = createRequire(import.meta.url);
const { parseTunnelOutput } = require_(path.join(__PROJECT_ROOT__, 'src/main/dbproxy.js'));

/* ---------------- which user and database a row starts with ---------------- */

test('a single literal allowed user is the answer — an auto-provisioned database', () => {
  assert.equal(soleAllowedUser(['alice@example.com']), 'alice@example.com');
});

test('a wildcard, a pattern, or several names is no answer', () => {
  assert.equal(soleAllowedUser(['*']), '');
  assert.equal(soleAllowedUser(['dev-*']), '');
  assert.equal(soleAllowedUser(['^dev-.*$']), '');
  assert.equal(soleAllowedUser(['ab', 'postgres']), '');
  assert.equal(soleAllowedUser([]), '');
  assert.equal(soleAllowedUser(undefined), '');
});

test('the same name twice is still one name', () => {
  assert.equal(soleAllowedUser(['alice', 'alice']), 'alice');
});

const devDb = {
  name: 'dev-db',
  allowedUsers: ['alice@example.com'],
  route: { user: 'alice@example.com', database: 'dvdrental' },
};

test('a tsh db login route fills in both the user and the database', () => {
  assert.deepEqual(dbDefaults(devDb), {
    user: 'alice@example.com', name: 'dvdrental', userFrom: 'route', nameFrom: 'route',
  });
});

test('with no route, the only allowed user still fills in the user', () => {
  const d = { ...devDb, route: null };
  assert.deepEqual(dbDefaults(d), { user: 'alice@example.com', name: '', userFrom: 'only', nameFrom: '' });
});

test('what you saved wins over the route and the allowed user', () => {
  assert.deepEqual(dbDefaults(devDb, { user: 'reporting', name: 'sales' }), {
    user: 'reporting', name: 'sales', userFrom: 'saved', nameFrom: 'saved',
  });
});

test('the database a Test landed in fills the name only when nothing else does', () => {
  const d = { ...devDb, route: null };
  assert.equal(dbDefaults(d, {}, { database: 'postgres' }).name, 'postgres');
  assert.equal(dbDefaults(d, {}, { database: 'postgres' }).nameFrom, 'server');
  assert.equal(dbDefaults(devDb, {}, { database: 'postgres' }).name, 'dvdrental');
});

test('a wildcard database with nothing saved stays blank', () => {
  assert.deepEqual(dbDefaults({ name: 'example-mysql', allowedUsers: ['*'] }), {
    user: '', name: '', userFrom: '', nameFrom: '',
  });
});

test('Postgres defaults to the "postgres" database rather than staying blank — a blank name connects as the user, which usually does not exist', () => {
  const r = dbDefaults({ name: 'self-hosted-pg', protocol: 'postgres', allowedUsers: ['*'] });
  assert.equal(r.name, 'postgres');
  assert.equal(r.nameFrom, 'default');
});

test('CockroachDB gets the same default — it speaks the Postgres wire protocol', () => {
  assert.equal(dbDefaults({ name: 'crdb', protocol: 'cockroachdb', allowedUsers: ['*'] }).name, 'postgres');
});

test('MySQL and Mongo have no such trap, so no default is forced on them', () => {
  assert.equal(dbDefaults({ name: 'example-mysql', protocol: 'mysql', allowedUsers: ['*'] }).name, '');
  assert.equal(dbDefaults({ name: 'example-mongo', protocol: 'mongodb', allowedUsers: ['*'] }).name, '');
});

test('a real route or saved name still wins over the Postgres default — it is the last resort, not a guess that outranks an answer', () => {
  const pg = { ...devDb, protocol: 'postgres' };
  assert.equal(dbDefaults(pg).name, 'dvdrental');
  assert.equal(dbDefaults({ ...pg, route: null }, { name: 'reporting' }).name, 'reporting');
});

/* ---------------- saved logins ---------------- */

const savedLogins = [
  { id: 'a', dbUser: 'app_ro', dbName: 'sales', label: 'read-only' },
  { id: 'b', dbUser: 'app_rw', dbName: 'sales', label: 'read-write', proxy: 'leaf.example.com', home: '/tmp/home-b' },
];

test('with no saved logins, resolveDbLogin falls through to dbDefaults unchanged', () => {
  assert.deepEqual(resolveDbLogin(devDb, {}), {
    ...dbDefaults(devDb), proxy: '', home: '', loginId: '',
  });
});

test('with saved logins but no preference, the most recently saved one wins', () => {
  const r = resolveDbLogin(devDb, { savedLogins });
  assert.equal(r.user, 'app_rw');
  assert.equal(r.name, 'sales');
  assert.equal(r.userFrom, 'saved-login');
  assert.equal(r.proxy, 'leaf.example.com');
  assert.equal(r.home, '/tmp/home-b');
  assert.equal(r.loginId, 'b');
});

test('a preferred login wins outright, even over a more recently saved one', () => {
  const r = resolveDbLogin(devDb, { savedLogins, preferredId: 'a' });
  assert.equal(r.user, 'app_ro');
  assert.equal(r.userFrom, 'preferred');
  assert.equal(r.proxy, '');
  assert.equal(r.loginId, 'a');
});

test('an unknown preferred id is ignored, falling back to the newest saved login', () => {
  const r = resolveDbLogin(devDb, { savedLogins, preferredId: 'does-not-exist' });
  assert.equal(r.loginId, 'b');
});

/* ---------------- the open tunnel ---------------- */

test('a Postgres tunnel URL escapes the @ of an email-shaped user', () => {
  assert.equal(tunnelUrl('postgres', { port: 61402, user: 'alice@example.com', name: 'dvdrental' }),
    'postgres://alice%40example.com@127.0.0.1:61402/dvdrental');
});

test('CockroachDB speaks the Postgres wire protocol, so the same URL', () => {
  assert.equal(tunnelUrl('cockroachdb', { port: 1, user: 'root' }), 'postgres://root@127.0.0.1:1');
});

test('no URL for a protocol without one, or without a port', () => {
  assert.equal(tunnelUrl('sqlserver', { port: 1, user: 'sa' }), '');
  assert.equal(tunnelUrl('postgres', { user: 'x' }), '');
});

const bins = {
  psql: { path: '/opt/homebrew/opt/libpq/bin/psql', found: true },
  mysql: { path: '/opt/homebrew/opt/mysql-client/bin/mysql', found: true },
  mongosh: { path: 'mongosh', found: false },
};

test('psql opens on the tunnel URL, by its real (keg-only) path', () => {
  assert.deepEqual(tunnelClient('postgres', { port: 61402, user: 'alice@example.com', name: 'dvdrental' }, bins), {
    tool: 'psql',
    command: '/opt/homebrew/opt/libpq/bin/psql',
    args: ['postgres://alice%40example.com@127.0.0.1:61402/dvdrental'],
  });
});

test('mysql opens over TCP on the tunnel, never the local socket', () => {
  assert.deepEqual(tunnelClient('mysql', { port: 3307, user: 'alice', name: 'shop' }, bins).args,
    ['--host=127.0.0.1', '--port=3307', '--protocol=TCP', '--user=alice', '--database=shop']);
});

test('no client when it is not installed, or the protocol has none of ours', () => {
  assert.equal(tunnelClient('mongodb', { port: 1 }, bins), null);
  assert.equal(tunnelClient('sqlserver', { port: 1 }, bins), null);
  assert.equal(tunnelClient('postgres', {}, bins), null);
});

/* ---------------- what tsh printed ---------------- */

const TSH_OUT = `Started authenticated tunnel for the PostgreSQL database "dev-db" in cluster "example.teleport.sh" on 127.0.0.1:61402.

Teleport Connect is a desktop app that can manage database proxies for you.
Learn more at https://goteleport.com/docs/connect-your-client/teleport-connect/#connecting-to-a-database

Use the following command to connect to the database or to the address above using other database GUI/CLI clients:
  $ psql postgres://alice%40example.com@localhost:61402/dvdrental
`;

test('the port and tsh\'s suggested command, from a real tunnel start', () => {
  assert.deepEqual(parseTunnelOutput(TSH_OUT), {
    port: 61402,
    command: 'psql postgres://alice%40example.com@localhost:61402/dvdrental',
  });
});

test('listening before the command arrives: the port alone', () => {
  assert.deepEqual(parseTunnelOutput(TSH_OUT.split('\n')[0]), { port: 61402, command: '' });
});

test('colour codes do not hide the port', () => {
  assert.equal(parseTunnelOutput('\x1b[1mStarted authenticated tunnel for x on 127.0.0.1:5000.\x1b[0m').port, 5000);
});

test('nothing listening yet: no port', () => {
  assert.deepEqual(parseTunnelOutput('ERROR: not logged in'), { port: null, command: '' });
});
