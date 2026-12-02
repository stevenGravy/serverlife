'use strict';
/**
 * Every long-running helper this app starts — `tsh proxy …` tunnels, the
 * database agent, `tsh vnet`, kubectl port-forwards and watches — written
 * down, so one left behind can be stopped.
 *
 * Quitting stops them (main.js's cleanupAndExit), but a ServerLife that never
 * reaches that — killed, crashed, an end-to-end test's throwaway instance
 * stopped hard — left them running on their own: tunnels that went on
 * renewing certificates, and asking tsh to log in again once they could
 * not, for days afterwards.
 *
 * So each ServerLife keeps one small file listing what it started, in a
 * directory shared by every instance on this machine (whatever profile it
 * runs with), and any ServerLife that starts looks for files whose owner is
 * gone and stops what they list. A helper is only stopped if its command
 * line still matches what was written down: a PID reused by something else
 * is left alone.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DIR = path.join(os.tmpdir(), `serverlife-helpers-${process.getuid ? process.getuid() : 'u'}`);
const mine = path.join(DIR, `${process.pid}.json`);
const tracked = new Map(); // pid -> { pid, cmd, label, at }

function save() {
  try {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    if (tracked.size) fs.writeFileSync(mine, JSON.stringify([...tracked.values()]), { mode: 0o600 });
    else if (fs.existsSync(mine)) fs.unlinkSync(mine);
  } catch { /* a helper not written down is only one that cannot be cleaned up later */ }
}

/** Write a spawned child down until it exits. */
function track(child, label = '') {
  if (!child?.pid) return child;
  const [file, ...args] = child.spawnargs || [];
  tracked.set(child.pid, { pid: child.pid, cmd: [path.basename(String(file || '')), ...args].join(' '), label, at: Date.now() });
  save();
  // Left on the list if this app exits first (quitting asks every helper to
  // stop but does not wait), so one that ignored the asking is still found
  // and stopped by the next ServerLife to start.
  child.once('exit', () => { tracked.delete(child.pid); save(); });
  return child;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Is `pid` still the process that was written down — not a stranger with its number? */
function stillOurs(entry) {
  try {
    const line = execFileSync('ps', ['-o', 'command=', '-p', String(entry.pid)], { encoding: 'utf8', timeout: 5000 }).trim();
    const [bin, ...rest] = entry.cmd.split(' ');
    return !!line && line.includes(bin) && line.includes(rest.slice(-3).join(' '));
  } catch { return false; }
}

/**
 * Stop what ServerLife instances that are no longer running left behind.
 * Run once at startup. Returns what was stopped, for the log.
 */
function reapOrphans() {
  if (process.platform === 'win32') return [];
  const stopped = [];
  let files = [];
  try { files = fs.readdirSync(DIR).filter((f) => /^\d+\.json$/.test(f)); } catch { return stopped; }
  for (const f of files) {
    const owner = Number(f.replace('.json', ''));
    if (owner === process.pid || alive(owner)) continue;
    const file = path.join(DIR, f);
    let entries = [];
    try { entries = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* unreadable: nothing to act on */ }
    for (const e of Array.isArray(entries) ? entries : []) {
      if (!e?.pid || !alive(e.pid) || !stillOurs(e)) continue;
      try { process.kill(e.pid, 'SIGTERM'); stopped.push(e); } catch { /* gone between the check and now */ }
    }
    try { fs.unlinkSync(file); } catch { /* already gone */ }
  }
  return stopped;
}

module.exports = { track, reapOrphans, DIR };
