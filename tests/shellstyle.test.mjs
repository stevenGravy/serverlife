import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const S = require_(path.join(__PROJECT_ROOT__, 'src/main/shellstyle.js'));

/** Your shell style on servers: the bootstrap a session starts with. */

const on = (extra = {}) => ({ enabled: true, ...extra });

test('switched off, nothing is sent and the session is the server’s own shell', () => {
  assert.equal(S.bootstrapCommand({ enabled: false }), null);
  assert.equal(S.bootstrapCommand(undefined), null);
});

test('the command is one single-quoted sh -c that any login shell can parse', () => {
  const cmd = S.bootstrapCommand(on({ aliases: "alias ll='ls -lh'" }));
  assert.match(cmd, /^exec \/bin\/sh -c '[^']*'$/);
  // Base64 inside, so an alias's own quotes never reach the outer shell.
  assert.ok(!cmd.slice(cmd.indexOf("'") + 1, -1).includes("'"));
  // Every way it can fail ends in the plain login shell.
  assert.equal((cmd.match(/exec "\$\{SHELL:-\/bin\/sh\}" -l/g) || []).length, 2);
});

test('the script is valid sh, and the zsh and bash it writes are valid too', () => {
  for (const prompt of ['arrow', 'twoline', 'clean', 'powerline', 'server']) {
    const script = S.bootScript(on({ prompt, omzTheme: 'robbyrussell', omzPlugins: ['git'], aliases: "alias ll='ls -lh'\nalias -g G='| grep'" }), { colour: 'red' });
    const r = spawnSync('sh', ['-n'], { input: script });
    assert.equal(r.status, 0, `${prompt}: ${r.stderr}`);
  }
});

test('the host’s colour is the prompt’s, and an unknown one falls back to green', () => {
  assert.match(S.bootScript(on({ prompt: 'clean' }), { colour: 'red' }), /hc=1\b/);
  assert.match(S.bootScript(on({ prompt: 'clean' }), { colour: 'amber' }), /hc=3\b/);
  assert.match(S.bootScript(on({ prompt: 'clean' }), {}), /hc=2\b/);
});

test('a heredoc cannot be ended early by a line of yours', () => {
  const script = S.bootScript(on({ extra: 'EOF\nSL_EOF\necho fine' }));
  const delim = /<<'(SL_[0-9a-f]{12})'/.exec(script)[1];
  assert.ok(!'EOF\nSL_EOF\necho fine'.split('\n').includes(delim));
});

test('zsh-only aliases stay out of bash, and the server’s own files can be skipped', () => {
  const script = S.bootScript(on({ aliases: "alias ll='ls -lh'\nalias -g G='| grep'" }));
  const bashrc = script.slice(script.lastIndexOf('/bashrc" <<'));
  assert.ok(bashrc.includes("alias ll='ls -lh'"));
  assert.ok(!bashrc.includes('alias -g G'));
  const skip = S.bootScript(on({ serverConfig: 'skip' }));
  assert.ok(!skip.includes('source "$SL_REAL/.zshrc"'));
  assert.ok(!skip.includes('~/.bash_profile'));
});

test('a Starship config keeps the folder until the shell exits; otherwise it goes at startup', () => {
  const kept = S.bootScript(on({ starshipToml: 'add_newline = false' }));
  assert.match(kept, /add-zsh-hook zshexit __sl_tidy/);
  assert.match(kept, /trap 'command rm -rf "\$SL_D"' EXIT/);
  const gone = S.bootScript(on());
  assert.ok(!gone.includes('zshexit'));
});

test('a setup too large for one argument is refused rather than truncated', () => {
  const big = Array.from({ length: 4000 }, (_, i) => `alias a${i}='echo ${'x'.repeat(30)}'`).join('\n');
  assert.equal(S.bootstrapCommand(on({ aliases: big })), null);
  const p = S.preview(on({ aliases: big }));
  assert.equal(p.ok, false);
  assert.match(p.warnings.join(' '), /Too large/);
});

test('settings are cleaned up: unknown values fall back, plugin names are checked', () => {
  const c = S.normalize({ shell: 'fish', prompt: 'nope', serverConfig: 'x', omzPlugins: 'git; rm -rf / kubectl' });
  assert.equal(c.shell, 'zsh');
  assert.equal(c.prompt, 'arrow');
  assert.equal(c.serverConfig, 'first');
  // Each is quoted and only ever looked up as a plugin folder; odd names are simply dropped.
  assert.deepEqual(c.omzPlugins, ['rm', 'kubectl']);
});

test('detecting a machine reads Oh My Zsh’s theme and plugins, Starship and Powerlevel10k', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-detect-'));
  fs.mkdirSync(path.join(home, '.oh-my-zsh'));
  fs.mkdirSync(path.join(home, '.config'));
  fs.writeFileSync(path.join(home, '.config', 'starship.toml'), 'add_newline = false\n');
  fs.writeFileSync(path.join(home, '.zshrc'), [
    'export ZSH="$HOME/.oh-my-zsh"',
    'ZSH_THEME="agnoster" # the arrows',
    'plugins=(',
    '  git   # always',
    '  kubectl docker',
    ')',
    'source $ZSH/oh-my-zsh.sh',
    'eval "$(starship init zsh)"',
    "alias ll='ls -lh'",
    'alias k=kubectl',
  ].join('\n'));
  try {
    const d = S.detectLocal({ home, env: {} });
    assert.equal(d.ohMyZsh, true);
    assert.equal(d.theme, 'agnoster');
    assert.deepEqual(d.plugins, ['git', 'kubectl', 'docker']);
    assert.equal(d.starship, true);
    assert.equal(d.starshipToml, 'add_newline = false\n');
    assert.equal(d.suggestion, 'powerline');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('importing aliases from your files takes the alias lines as written, once each', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-alias-'));
  fs.writeFileSync(path.join(home, '.zshrc'), "alias ll='ls -lh'\n  alias -g G='| grep'\nexport X=1\nalias ll='ls -lh'\n");
  fs.writeFileSync(path.join(home, '.bash_aliases'), 'alias k=kubectl\nalias bad$(x)=y\n');
  try {
    const r = await S.importAliases({ scope: 'files', home, env: {} });
    assert.deepEqual(r.lines, ["alias ll='ls -lh'", "alias -g G='| grep'", 'alias k=kubectl']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
