import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const T = require_(path.join(__PROJECT_ROOT__, 'src/main/teleport.js'));

/**
 * A login with no tsh to run it says so.
 *
 * execFile fails with ENOENT and nothing on stderr, and the callers' fallback
 * used to be "check the proxy address" — the one thing that was fine.
 */

test.after(() => T.setTshPath(''));

test('a login against a tsh that is not there reports tsh missing, not a bad proxy', async () => {
  T.setTshPath('/nonexistent/serverlife-test/tsh');
  const r = await T.login({ proxy: 'proxy.example.com' });
  assert.equal(r.ok, false);
  assert.match(r.tshMissing, /^tsh was not found on this machine \(looked for \/nonexistent\/serverlife-test\/tsh\)/);
  assert.match(r.tshMissing, /Locate tsh/);
  // The message is where every caller already looks for tsh's own words.
  assert.equal(r.stderr, r.tshMissing);
  // Nothing ran, so neither the proxy nor the version is to blame.
  assert.equal(r.unreachable, null);
  assert.equal(r.compat, null);
});

test('the status read agrees that it is missing', () => {
  T.setTshPath('/nonexistent/serverlife-test/tsh');
  const s = T.tshStatus();
  assert.equal(s.found, false);
  assert.equal(s.override, '/nonexistent/serverlife-test/tsh');
});
