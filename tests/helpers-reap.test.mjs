import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const H = require_(path.join(__PROJECT_ROOT__, 'src/main/helpers.js'));

/**
 * Helpers a ServerLife left running when it went away without quitting —
 * tunnels that kept renewing certificates and asking tsh to log in again —
 * are stopped by the next one to start. Only those: a PID now used by
 * something else, and anything a running ServerLife owns, are left alone.
 */

const DEAD_OWNER = 2147480000;        // no process has this pid
const sleeper = () => spawn('sleep', ['300']);
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const exited = (child) => new Promise((r) => { if (child.exitCode !== null || child.signalCode) r(); else child.once('exit', r); });
const leftBy = (owner, entries) => {
  fs.mkdirSync(H.DIR, { recursive: true });
  fs.writeFileSync(path.join(H.DIR, `${owner}.json`), JSON.stringify(entries));
};

test('what a ServerLife that is gone left behind is stopped', { skip: process.platform === 'win32' }, async () => {
  const child = sleeper();
  leftBy(DEAD_OWNER, [{ pid: child.pid, cmd: 'sleep 300', label: 'test tunnel' }]);
  const stopped = H.reapOrphans();
  assert.ok(stopped.some((e) => e.pid === child.pid), JSON.stringify(stopped));
  await exited(child);
  assert.equal(isAlive(child.pid), false);
  assert.equal(fs.existsSync(path.join(H.DIR, `${DEAD_OWNER}.json`)), false);
});

test('a pid that is now something else is left alone', { skip: process.platform === 'win32' }, async () => {
  const child = sleeper();
  leftBy(DEAD_OWNER, [{ pid: child.pid, cmd: 'tsh --proxy=example.com proxy db --tunnel mydb', label: 'tsh proxy db' }]);
  const stopped = H.reapOrphans();
  assert.equal(stopped.length, 0);
  assert.equal(isAlive(child.pid), true);
  child.kill();
  await exited(child);
});

test('a running ServerLife’s helpers are not touched', { skip: process.platform === 'win32' }, async () => {
  const child = sleeper();
  // This test process stands in for a ServerLife that is still running.
  leftBy(process.ppid, [{ pid: child.pid, cmd: 'sleep 300', label: 'live tunnel' }]);
  const stopped = H.reapOrphans();
  assert.equal(stopped.length, 0);
  assert.equal(isAlive(child.pid), true);
  child.kill();
  await exited(child);
  fs.rmSync(path.join(H.DIR, `${process.ppid}.json`), { force: true });
});

test('a tracked child is written down while it runs, and forgotten when it exits', { skip: process.platform === 'win32' }, async () => {
  const child = sleeper();
  H.track(child, 'test');
  const mine = path.join(H.DIR, `${process.pid}.json`);
  const listed = JSON.parse(fs.readFileSync(mine, 'utf8'));
  assert.ok(listed.some((e) => e.pid === child.pid && e.cmd === 'sleep 300'), JSON.stringify(listed));
  child.kill();
  await exited(child);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.existsSync(mine), false);
});
