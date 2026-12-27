import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const T = require_(path.join(__PROJECT_ROOT__, 'src/main/teleport.js'));

/**
 * An unreachable proxy, as `tsh login` reports it.
 *
 * Each input is what tsh 18 actually printed (colour codes and all) against a
 * proxy that timed out, a name with no DNS record, and a port nothing was
 * listening on. These used to come back as a generic "login failed — try a
 * terminal", which a terminal does not fix.
 */

const RED = '\u001b[31mERROR: \u001b[0m';

test('a proxy that never answers is called unreachable, by name', () => {
  const err = `${RED}Get "https://proxy.example.com:443/webapi/ping": context deadline exceeded (Client.Timeout exceeded while awaiting headers)`;
  const msg = T.unreachableReason(err, 'proxy.example.com');
  assert.match(msg, /^Your current network can't reach proxy\.example\.com: it isn't answering/);
  assert.match(msg, /may be down/);
});

test('a name with no DNS record says so', () => {
  const err = `${RED}Teleport proxy not available at proxy address nope.invalid:3080 or nope.invalid:443\n`
    + '\tGet "https://nope.invalid:3080/webapi/ping": dial tcp: lookup nope.invalid: no such host, '
    + 'Get "https://nope.invalid:443/webapi/ping": dial tcp: lookup nope.invalid: no such host';
  assert.match(T.unreachableReason(err, 'nope.invalid'), /^Your current network can't find nope\.invalid: there's no DNS record/);
});

test('a refused connection says nothing is listening', () => {
  const err = `${RED}Get "https://127.0.0.1:1/webapi/ping": dial tcp 127.0.0.1:1: connect: connection refused`;
  assert.match(T.unreachableReason(err, '127.0.0.1:1'), /^Your current network can't reach 127\.0\.0\.1:1: the connection was refused/);
});

test('the proxy is named from the error when the caller did not pass one', () => {
  const err = `${RED}Get "https://proxy.example.com:443/webapi/ping": context deadline exceeded (Client.Timeout exceeded while awaiting headers)`;
  assert.match(T.unreachableReason(err), /^Your current network can't reach proxy\.example\.com:/);
});

test('failures that are not about reaching the proxy are left alone', () => {
  // An untapped security key times out too, against a proxy that answered.
  assert.equal(T.unreachableReason(`${RED}context deadline exceeded`, 'x.example.com'), null);
  assert.equal(T.unreachableReason(`${RED}access denied to steven connecting to node1`, 'x.example.com'), null);
  assert.equal(T.unreachableReason(`${RED}ssh: no key found`, 'x.example.com'), null);
  assert.equal(T.unreachableReason('', 'x.example.com'), null);
});
