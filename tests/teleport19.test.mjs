import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const teleport = require_(path.join(__PROJECT_ROOT__, 'src/main/teleport.js'));
const aiclients = require_(path.join(__PROJECT_ROOT__, 'src/main/aiclients.js'));
const appsproxy = require_(path.join(__PROJECT_ROOT__, 'src/main/appsproxy.js'));

/**
 * Teleport 18.11 / 19 additions: specific logins in access requests,
 * MCP server apps, and desktop recordings exported to video — against a
 * stand-in tsh that answers the way the real one does.
 */

function fakeTsh(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-faketsh-'));
  const file = path.join(dir, 'tsh');
  fs.writeFileSync(file, `#!/usr/bin/env node\nconst args = process.argv.slice(2).filter((a) => !a.startsWith('--proxy='));\nconst fs = require('fs');\n${script}\n`, { mode: 0o755 });
  return { file, dir, done: () => { teleport.setTshPath(''); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('a login asked for is written the way --resource takes it, commas escaped', () => {
  assert.equal(teleport.resourceWithLogins('/main/node/u1', ['root', 'ubuntu']), '/main/node/u1?logins=root,ubuntu');
  assert.equal(teleport.resourceWithLogins('/main/node/u1', ['odd,name']), '/main/node/u1?logins=odd\\,name');
  assert.equal(teleport.resourceWithLogins('/main/node/u1', []), '/main/node/u1');
  // Each resource stays its own repeated flag, constraint and all.
  const args = teleport.createRequestArgs({ resources: ['/main/node/u1?logins=root', '/main/node/u2'] });
  assert.deepEqual(args.filter((a) => a.startsWith('--resource=')), ['--resource=/main/node/u1?logins=root', '--resource=/main/node/u2']);
});

test('specific logins are offered only by a tsh whose help says it understands them', async () => {
  const v19 = fakeTsh(`if (args.join(' ') === 'request create --help') console.log('--resource=RESOURCE ...  Resource ID to request, with optional inline constraints ("/main/node/<node-uuid>?logins=root").');`);
  try {
    teleport.setTshPath(v19.file);
    assert.equal((await teleport.requestCaps()).loginConstraints, true);
  } finally { v19.done(); }
  const v18 = fakeTsh(`if (args.join(' ') === 'request create --help') console.log('--resource=RESOURCE ...  Resource ID to request.');`);
  try {
    teleport.setTshPath(v18.file);
    assert.equal((await teleport.requestCaps()).loginConstraints, false);
  } finally { v18.done(); }
});

test('desktop sessions are listed beside terminal ones, and marked for video', async () => {
  const events = [
    { event: 'session.end', sid: 'ssh-1', proto: 'ssh', server_hostname: 'web-1', login: 'root', user: 'alice', interactive: true, session_start: '2026-12-01T10:00:00Z', session_stop: '2026-12-01T10:05:00Z' },
    { event: 'windows.desktop.session.end', sid: 'rdp-1', desktop_name: 'win-dc-1', desktop_addr: '10.0.0.5:3389', windows_user: 'Administrator', user: 'alice', recorded: true, session_start: '2026-12-02T09:00:00Z', session_stop: '2026-12-02T09:30:00Z' },
    { event: 'windows.desktop.session.end', sid: 'rdp-2', desktop_name: 'win-2', user: 'bob', recorded: false },
    { event: 'beam.destroyed', sid: 'beam-1' },
  ];
  const t = fakeTsh(`if (args[0] === 'recordings' && args[1] === 'ls') console.log(${JSON.stringify(JSON.stringify(events))});`);
  try {
    teleport.setTshPath(t.file);
    const r = await teleport.listRecordings({ proxy: 'example.com:443', fromUtc: '2026-11-01', toUtc: '2026-12-04' });
    assert.equal(r.ok, true);
    const by = Object.fromEntries(r.recordings.map((x) => [x.sid, x]));
    assert.deepEqual(Object.keys(by).sort(), ['rdp-1', 'rdp-2', 'ssh-1']);
    assert.equal(by['rdp-1'].proto, 'desktop');
    assert.equal(by['rdp-1'].node, 'win-dc-1');
    assert.equal(by['rdp-1'].login, 'Administrator');
    assert.equal(by['rdp-1'].video, true);
    assert.equal(by['rdp-1'].durationMs, 30 * 60 * 1000);
    assert.equal(by['rdp-2'].video, false);
    assert.equal(by['rdp-2'].playable, false);
    assert.equal(by['ssh-1'].proto, 'ssh');
    assert.equal(by['ssh-1'].video, false);
  } finally { t.done(); }
});

test('exporting a video runs tsh recordings export and returns the file it wrote', async () => {
  const t = fakeTsh(`
    if (args[0] === 'recordings' && args[1] === 'export') {
      const out = args.find((a) => a.startsWith('--out=')).slice(6);
      if (args.includes('missing')) { console.error('ERROR: recording missing not found'); process.exit(1); }
      fs.writeFileSync(out, 'video-bytes');
    }`);
  const out = path.join(t.dir, 'session.avi');
  try {
    teleport.setTshPath(t.file);
    const ok = await teleport.exportRecording('rdp-1', { proxy: 'example.com:443', out, encoder: 'avi' });
    assert.equal(ok.ok, true);
    assert.equal(fs.readFileSync(out, 'utf8'), 'video-bytes');
    const bad = await teleport.exportRecording('missing', { proxy: 'example.com:443', out: path.join(t.dir, 'x.avi'), encoder: 'avi' });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /not found/);
  } finally { t.done(); }
  assert.deepEqual(teleport.exportRecordingArgs('s1', { proxy: 'p:443', out: '/tmp/a.mp4', encoder: 'ffmpeg' }),
    ['--proxy=p:443', 'recordings', 'export', '--encoder=ffmpeg', '--out=/tmp/a.mp4', 's1']);
});

test('MCP apps come back as the mcpServers entries tsh mcp config writes', async () => {
  const t = fakeTsh(`
    if (args[0] === 'mcp' && args[1] === 'config') {
      const file = args.find((a) => a.startsWith('--client-config=')).slice(16);
      const name = args[args.length - 1];
      if (name === 'gone') { console.error('ERROR: mcp server "gone" not found'); process.exit(1); }
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      j.mcpServers['teleport-mcp-' + name] = { command: '/usr/local/bin/tsh', args: ['mcp', 'connect', name] };
      fs.writeFileSync(file, JSON.stringify(j));
    }`);
  try {
    teleport.setTshPath(t.file);
    const r = await teleport.mcpServersFor({ proxy: 'example.com:443', names: ['github', 'gone', 'jira'] });
    assert.deepEqual(Object.keys(r.servers).sort(), ['teleport-mcp-github', 'teleport-mcp-jira']);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].name, 'gone');
  } finally { t.done(); }
  assert.deepEqual(teleport.mcpLoginArgs('github', { proxy: 'p:443' }), ['--proxy=p:443', 'mcp', 'login', 'github']);
});

test('each assistant gets the Teleport MCP servers in its own dialect, beside ServerLife’s', () => {
  const spec = { command: '/app/ServerLife', args: ['/app/mcp.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' } };
  const extra = {
    'teleport-mcp-github': { command: '/usr/local/bin/tsh', args: ['mcp', 'connect', 'github'] },
    'remote-http': { type: 'http', url: 'https://mcp.example.com/mcp' },
  };
  const claude = JSON.parse(aiclients.mcpFor('claude', spec, { extra }).args[1]).mcpServers;
  assert.deepEqual(Object.keys(claude).sort(), ['remote-http', 'serverlife', 'teleport-mcp-github']);
  const codex = aiclients.mcpFor('codex', spec, { extra }).args.join(' ');
  assert.match(codex, /mcp_servers\.teleport-mcp-github\.command="\/usr\/local\/bin\/tsh"/);
  assert.ok(!codex.includes('remote-http'), 'Codex takes stdio servers only');
  const oc = aiclients.mcpFor('opencode', spec, { extra, tmpDir: os.tmpdir() });
  const ocConfig = JSON.parse(oc.files[0][1]).mcp;
  assert.equal(ocConfig['remote-http'].type, 'remote');
  assert.deepEqual(ocConfig['teleport-mcp-github'].command, ['/usr/local/bin/tsh', 'mcp', 'connect', 'github']);
  // And nothing extra when none are chosen.
  assert.deepEqual(Object.keys(JSON.parse(aiclients.mcpFor('claude', spec).args[1]).mcpServers), ['serverlife']);
});

test('an MCP app says whether it is stdio (no login) or HTTP (may have OAuth)', async () => {
  const apps = [
    { kind: 'app', sub_kind: 'mcp', metadata: { name: 'mcp-everything' }, spec: { uri: 'mcp+stdio://' } },
    { kind: 'app', sub_kind: 'mcp', metadata: { name: 'github-mcp' }, spec: { uri: 'mcp+https://api.githubcopilot.com/mcp/' } },
    { kind: 'app', metadata: { name: 'grafana' }, spec: { uri: 'http://localhost:3000', public_addr: 'grafana.example.com' } },
  ];
  const t = fakeTsh(`if (args[0] === 'apps' && args[1] === 'ls') console.log(${JSON.stringify(JSON.stringify(apps))});`);
  try {
    teleport.setTshPath(t.file);
    const by = Object.fromEntries((await appsproxy.listApps({ proxy: 'example.com:443' })).map((a) => [a.name, a]));
    assert.equal(by['mcp-everything'].transport, 'mcp');
    assert.equal(by['mcp-everything'].mcpTransport, 'stdio');
    assert.equal(by['github-mcp'].mcpTransport, 'http');
    assert.equal(by.grafana.mcpTransport, null);
  } finally { t.done(); }
});
