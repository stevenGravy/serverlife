'use strict';
/**
 * Your shell, on servers — the prompt, theme, plugins and aliases you have
 * on this machine, carried into an SSH or Teleport session without
 * installing anything there.
 *
 * A remote session normally starts the server's own login shell, which has
 * none of what makes yours yours. Installing Oh My Zsh on every machine you
 * touch is not an option on most of them (shared accounts, customer
 * servers, production), so this does what sshrc and xxh do: the session is
 * started with a small bootstrap instead of a bare shell. It writes your
 * startup files into a private temporary directory (mktemp -d, mode 700),
 * starts zsh or bash pointed at them, and removes the directory as soon as
 * the shell has read them — nothing in the account's home is touched, and
 * nothing is left behind. Where the server has a framework of its own
 * (Oh My Zsh in ~/.oh-my-zsh, Starship on the PATH) your theme, plugins and
 * Starship config are used with it; where it does not, a built-in prompt in
 * the same spirit is drawn instead, in plain shell, with nothing to install.
 *
 * The bootstrap is one `exec /bin/sh -c '…'` line, written so that every
 * login shell can parse it (bash, zsh, dash, fish, tcsh) and so that any
 * failure along the way — no mktemp, no base64, no zsh or bash — ends in
 * the server's ordinary login shell rather than a broken session.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const DEFAULTS = Object.freeze({
  enabled: false,
  shell: 'zsh',            // 'zsh' (bash where there is no zsh) | 'bash' | 'login' (the account's own)
  serverConfig: 'first',   // 'first': the account's own startup files, then yours | 'skip': yours only
  prompt: 'arrow',         // 'server' | 'clean' | 'arrow' | 'twoline' | 'powerline'
  useOhMyZsh: true,
  omzTheme: '',
  omzPlugins: [],
  useStarship: true,
  starshipToml: '',
  aliases: '',
  extra: '',
});

const PROMPTS = [
  { value: 'arrow', label: 'Arrow — ➜ host dir git:(branch), like Oh My Zsh’s default' },
  { value: 'twoline', label: 'Two lines — directory and branch above, ❯ below, like Pure' },
  { value: 'clean', label: 'Clean — user@host:dir (branch)$' },
  { value: 'powerline', label: 'Powerline — coloured segments (needs a Powerline or Nerd Font)' },
  { value: 'server', label: 'The server’s own prompt — leave it alone' },
];

/*
 * Host colours (util.js's HOST_COLORS) as terminal colour numbers, so the
 * host in the prompt is the colour the host list gives it — production red
 * in the terminal too, not only in the sidebar.
 */
const COLOUR_NUM = { red: 1, amber: 3, green: 2, blue: 4, purple: 5, cyan: 6, pink: 13, grey: 8 };
const DEFAULT_HOST_COLOUR = 2;

// Linux allows one argument at most 128 KiB; the whole bootstrap is one.
const MAX_COMMAND = 100 * 1024;

function normalize(cfg) {
  const c = { ...DEFAULTS, ...(cfg && typeof cfg === 'object' ? cfg : {}) };
  if (!['zsh', 'bash', 'login'].includes(c.shell)) c.shell = DEFAULTS.shell;
  if (!['first', 'skip'].includes(c.serverConfig)) c.serverConfig = DEFAULTS.serverConfig;
  if (!PROMPTS.some((p) => p.value === c.prompt)) c.prompt = DEFAULTS.prompt;
  c.omzTheme = String(c.omzTheme || '').trim();
  c.omzPlugins = (Array.isArray(c.omzPlugins) ? c.omzPlugins : String(c.omzPlugins || '').split(/[\s,]+/))
    .map((p) => String(p).trim()).filter((p) => /^[\w.@+][\w.@+-]*$/.test(p));
  for (const k of ['starshipToml', 'aliases', 'extra']) c[k] = String(c[k] || '');
  return c;
}

/* ------------------------------------------------------------------ */
/* The prompts                                                         */
/* ------------------------------------------------------------------ */

const PL = '\uE0B0';   // the Powerline separator

/*
 * Each prompt is rebuilt before it is drawn (zsh's precmd, bash's
 * PROMPT_COMMAND), so the branch and the last command's status are plain
 * values by then — no prompt_subst, no command substitution in the prompt
 * string itself, and a branch name is reduced to safe characters before it
 * is put there.
 */
const ZSH_PROMPT = {
  clean: { git: ' %F{242}($b)%f', ps: 'PROMPT="%F{$hc}%n@%m%f:%F{blue}%~%f$g%# "' },
  arrow: { git: ' %F{blue}git:(%F{red}$b%F{blue})%f', ps: 'PROMPT="%B%F{$ok}➜%f%b %F{$hc}%m%f %F{cyan}%c%f$g "' },
  twoline: { git: ' %F{242}$b%f', ps: 'PROMPT=$\'\\n\'"%F{blue}%~%f$g  %F{$hc}%n@%m%f"$\'\\n\'"%F{$pk}❯%f "' },
  powerline: {
    git: ` %K{yellow}%F{blue}${PL}%F{black} $b %k%F{yellow}`,
    ps: `[[ -n $b ]] || g=' %k%F{blue}'; PROMPT="%K{$hc}%F{black} %n@%m %K{blue}%F{$hc}${PL}%F{black} %~$g${PL}%f "`,
  },
};

function zshPrompt(preset, hc) {
  const p = ZSH_PROMPT[preset];
  if (!p) return '';
  return [
    `__sl_prompt() {`,
    `  local e=$? hc=${hc} b g='' ok=green pk=magenta`,
    `  (( e )) && { ok=red; pk=red; }`,
    `  b=$(command git symbolic-ref --short HEAD 2>/dev/null || command git rev-parse --short HEAD 2>/dev/null)`,
    `  b=\${b//[^A-Za-z0-9._\\/-]/?}`,
    `  [[ -n $b ]] && g="${p.git}"`,
    `  ${p.ps}`,
    `  RPROMPT=''`,
    `}`,
    `autoload -Uz add-zsh-hook 2>/dev/null && add-zsh-hook precmd __sl_prompt || precmd_functions+=(__sl_prompt)`,
  ].join('\n');
}

/*
 * String.raw keeps the backslashes bash's prompt escapes need, but would
 * still read ${hc} as JavaScript, so the shell's own ${…} is written $[…]
 * here and turned back by braced().
 */
const braced = (t) => t.replace(/\$\[(\w+)\]/g, '${$1}');
const BASH_PROMPT = {
  clean: { git: String.raw` \[\e[90m\]($b)\[\e[0m\]`, ps: String.raw`PS1="\[\e[38;5;$[hc]m\]\u@\h\[\e[0m\]:\[\e[34m\]\w\[\e[0m\]$g\\$ "` },
  arrow: { git: String.raw` \[\e[34m\]git:(\[\e[31m\]$b\[\e[34m\])\[\e[0m\]`, ps: String.raw`PS1="\[\e[1;$[ok]m\]➜\[\e[0m\] \[\e[38;5;$[hc]m\]\h\[\e[0m\] \[\e[36m\]\W\[\e[0m\]$g "` },
  twoline: { git: String.raw` \[\e[90m\]$b\[\e[0m\]`, ps: String.raw`PS1="\n\[\e[34m\]\w\[\e[0m\]$g  \[\e[38;5;$[hc]m\]\u@\h\[\e[0m\]\n\[\e[$[pk]m\]❯\[\e[0m\] "` },
  powerline: {
    git: String.raw` \[\e[43m\e[34m\]SEP\[\e[30m\] $b \[\e[0m\e[33m\]`.replace('SEP', PL),
    ps: (String.raw`[ -n "$b" ] || g=' \[\e[0m\e[34m\]'; PS1="\[\e[48;5;$[hc]m\e[30m\] \u@\h \[\e[44m\e[38;5;$[hc]m\]SEP\[\e[30m\] \w$g` + 'SEP' + String.raw`\[\e[0m\] "`).replace(/SEP/g, PL),
  },
};

function bashPrompt(preset, hc) {
  const p = BASH_PROMPT[preset];
  if (!p) return '';
  return [
    `__sl_prompt() {`,
    `  local e=\${__sl_e:-0} hc=${hc} b g='' ok=32 pk=35`,
    `  [ "$e" = 0 ] || { ok=31; pk=31; }`,
    `  b=$(command git symbolic-ref --short HEAD 2>/dev/null || command git rev-parse --short HEAD 2>/dev/null)`,
    `  b=\${b//[^A-Za-z0-9._\\/-]/?}`,
    `  [ -n "$b" ] && g="${braced(p.git)}"`,
    `  ${braced(p.ps)}`,
    `}`,
    // The status is taken first, before anything else the server's own
    // PROMPT_COMMAND runs; the prompt is set last, so it is the one shown.
    `PROMPT_COMMAND='__sl_e=$?;'"\${PROMPT_COMMAND:+$PROMPT_COMMAND;}"'__sl_prompt'`,
  ].join('\n');
}

/* ------------------------------------------------------------------ */
/* What gets sent                                                      */
/* ------------------------------------------------------------------ */

function shQuote(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

/** Your style for zsh, applied after the account's own .zshrc (when that is read at all). */
function zshStyle(c, hc) {
  const out = ['SL_PROMPT_DONE='];
  if (c.useOhMyZsh) {
    out.push(
      '# Oh My Zsh, where this server has it: your theme and the plugins it has of yours',
      'SL_OMZ="${ZSH:-$HOME/.oh-my-zsh}"',
      `SL_OMZ_THEME=${shQuote(c.omzTheme)}`,
      `SL_OMZ_PLUGINS=(${c.omzPlugins.map(shQuote).join(' ')})`,
      'if [[ -r "$SL_OMZ/oh-my-zsh.sh" && ( -n $SL_OMZ_THEME || ${#SL_OMZ_PLUGINS} -gt 0 ) ]]; then',
      '  SL_OMZ_CUSTOM="${ZSH_CUSTOM:-$SL_OMZ/custom}"',
      '  if (( ${+functions[omz]} )); then',
      '    # Already loaded by the account\'s own .zshrc: switch the theme, add the plugins.',
      '    for t in "$SL_OMZ_CUSTOM/themes/$SL_OMZ_THEME.zsh-theme" "$SL_OMZ_CUSTOM/$SL_OMZ_THEME.zsh-theme" "$SL_OMZ/themes/$SL_OMZ_THEME.zsh-theme"; do',
      '      [[ -n $SL_OMZ_THEME && -r $t ]] && { RPROMPT=\'\'; ZSH_THEME="$SL_OMZ_THEME"; source "$t"; SL_PROMPT_DONE=1; break; }',
      '    done',
      '    for p in $SL_OMZ_PLUGINS; do',
      '      for f in "$SL_OMZ_CUSTOM/plugins/$p/$p.plugin.zsh" "$SL_OMZ/plugins/$p/$p.plugin.zsh"; do',
      '        [[ -r $f ]] && { source "$f"; break; }',
      '      done',
      '    done',
      '  else',
      '    export ZSH="$SL_OMZ"',
      '    ZSH_THEME="$SL_OMZ_THEME"',
      '    plugins=()',
      '    for p in $SL_OMZ_PLUGINS; do',
      '      [[ -d "$SL_OMZ_CUSTOM/plugins/$p" || -d "$ZSH/plugins/$p" ]] && plugins+=("$p")',
      '    done',
      '    ZSH_DISABLE_COMPFIX=true DISABLE_AUTO_UPDATE=true',
      '    source "$ZSH/oh-my-zsh.sh"',
      '    [[ -n $ZSH_THEME ]] && SL_PROMPT_DONE=1',
      '  fi',
      '  [[ $SL_OMZ_THEME == powerlevel10k* && -r "$HOME/.p10k.zsh" ]] && source "$HOME/.p10k.zsh"',
      'fi',
      'unset SL_OMZ SL_OMZ_THEME SL_OMZ_PLUGINS SL_OMZ_CUSTOM');
  }
  if (c.useStarship) {
    out.push(
      '# Starship, where this server has it',
      'if command -v starship >/dev/null 2>&1; then',
      c.starshipToml.trim() ? '  export STARSHIP_CONFIG="$SL_D/starship.toml"' : '',
      '  eval "$(starship init zsh)"; SL_PROMPT_DONE=1',
      'fi');
  }
  if (c.prompt !== 'server') {
    out.push(`# Otherwise ServerLife's own prompt`, 'if [[ -z $SL_PROMPT_DONE ]]; then', zshPrompt(c.prompt, hc), 'fi');
  }
  out.push('unset SL_PROMPT_DONE');
  if (c.aliases.trim()) out.push('# Your aliases', '{', c.aliases, '} 2>/dev/null');
  if (c.extra.trim()) out.push('# Your extra lines', c.extra);
  return out.filter((l) => l !== '').join('\n');
}

/** The same for bash. Oh My Zsh does not apply; Starship and the built-in prompts do. */
function bashStyle(c, hc) {
  const out = ['SL_PROMPT_DONE='];
  if (c.useStarship) {
    out.push(
      '# Starship, where this server has it',
      'if command -v starship >/dev/null 2>&1; then',
      c.starshipToml.trim() ? '  export STARSHIP_CONFIG="$SL_D/starship.toml"' : '',
      '  eval "$(starship init bash)"; SL_PROMPT_DONE=1',
      'fi');
  }
  if (c.prompt !== 'server') out.push('if [ -z "$SL_PROMPT_DONE" ]; then', bashPrompt(c.prompt, hc), 'fi');
  out.push('unset SL_PROMPT_DONE');
  // zsh-only alias forms (-g global, -s suffix) are left out rather than
  // printed as errors at every bash prompt.
  const aliases = c.aliases.split('\n').filter((l) => !/^\s*alias\s+-[gs]\b/.test(l)).join('\n');
  if (aliases.trim()) out.push('# Your aliases', '{', aliases, '} 2>/dev/null');
  if (c.extra.trim()) out.push('# Your extra lines', c.extra);
  return out.filter((l) => l !== '').join('\n');
}

/**
 * The script the bootstrap runs on the server, in POSIX sh. Exported for
 * the preview in the settings dialog and for the tests.
 */
function bootScript(cfg, ctx = {}) {
  const c = normalize(cfg);
  const hc = COLOUR_NUM[ctx.colour] ?? DEFAULT_HOST_COLOUR;
  // A delimiter no line of yours can be, so nothing you wrote ends a heredoc early.
  const EOF = 'SL_' + crypto.randomBytes(6).toString('hex');
  const file = (name, body) => `cat > "$D/${name}" <<'${EOF}'\n${body}\n${EOF}`;
  const theirs = c.serverConfig === 'first';
  // The starship config has to outlive startup — starship reads it at every
  // prompt — so with one, the directory goes when the shell exits instead.
  const keep = c.useStarship && !!c.starshipToml.trim();

  const zshFiles = [
    file('.zshenv', [
      'SL_D="$ZDOTDIR"; ZDOTDIR="$HOME"',
      theirs ? '[[ -r "$HOME/.zshenv" ]] && source "$HOME/.zshenv"' : '',
      // The account's own files live where its .zshenv says, if it moved them.
      'SL_REAL="${ZDOTDIR:-$HOME}"; ZDOTDIR="$SL_D"',
    ].filter(Boolean).join('\n')),
    file('.zprofile', theirs
      ? 'ZDOTDIR="$SL_REAL"; [[ -r "$SL_REAL/.zprofile" ]] && source "$SL_REAL/.zprofile"; ZDOTDIR="$SL_D"'
      : ':'),
    file('.zshrc', [
      'ZDOTDIR="$SL_REAL"',
      theirs ? '[[ -r "$SL_REAL/.zshrc" ]] && source "$SL_REAL/.zshrc"' : '',
      zshStyle(c, hc),
      // Back to ours for one more file: .zlogin, which is where we tidy up.
      'ZDOTDIR="$SL_D"',
    ].filter(Boolean).join('\n')),
    file('.zlogin', [
      'ZDOTDIR="$SL_REAL"',
      theirs ? '[[ -r "$SL_REAL/.zlogin" ]] && source "$SL_REAL/.zlogin"' : '',
      keep
        ? 'autoload -Uz add-zsh-hook 2>/dev/null; __sl_tidy() { command rm -rf "$SL_D"; }; add-zsh-hook zshexit __sl_tidy 2>/dev/null'
        : 'command rm -rf "$SL_D"; unset SL_D',
      'unset SL_REAL',
    ].filter(Boolean).join('\n')),
  ];

  const bashFile = file('bashrc', [
    // What a login shell reads, since --rcfile makes this one a non-login shell.
    '[ -r /etc/profile ] && . /etc/profile',
    theirs ? 'if [ -r ~/.bash_profile ]; then . ~/.bash_profile; elif [ -r ~/.bash_login ]; then . ~/.bash_login; elif [ -r ~/.profile ]; then . ~/.profile; fi' : '',
    bashStyle(c, hc),
    keep ? 'trap \'command rm -rf "$SL_D"\' EXIT' : 'command rm -rf "$SL_D"; unset SL_D',
  ].filter(Boolean).join('\n'));

  const lines = [
    '# ServerLife: your shell style, for this session only. Removed once the shell has started.',
    'D="$SL_D"',
    'fallback() { command rm -rf "$D"; unset SL_D; exec "${SHELL:-/bin/sh}" -l; }',
    `want=${c.shell}`,
    'if [ "$want" = login ]; then case "${SHELL##*/}" in zsh) want=zsh ;; bash) want=bash ;; *) fallback ;; esac; fi',
    'if [ "$want" = zsh ] && ! command -v zsh >/dev/null 2>&1; then want=bash; fi',
    'if [ "$want" = bash ] && ! command -v bash >/dev/null 2>&1; then fallback; fi',
    keep ? file('starship.toml', c.starshipToml) : '',
    'if [ "$want" = zsh ]; then',
    ...zshFiles,
    '  ZDOTDIR="$D" SL_D="$D" exec zsh -l',
    'fi',
    bashFile,
    'SL_D="$D" exec bash --rcfile "$D/bashrc" -i',
  ];
  return lines.filter((l) => l !== '').join('\n') + '\n';
}

/**
 * The remote command a session is started with, or null when there is
 * nothing to send (switched off, or too large to send as one argument).
 */
function bootstrapCommand(cfg, ctx = {}) {
  const c = normalize(cfg);
  if (!c.enabled) return null;
  const b64 = Buffer.from(bootScript(c, ctx)).toString('base64');
  /*
   * No single quotes anywhere inside, so the whole thing is one '…' string to
   * whichever login shell parses it. `base64 -d` is GNU and BusyBox, `-D` is
   * older macOS; with neither, or no mktemp, it is the plain login shell.
   */
  const inner = [
    'd=$(mktemp -d 2>/dev/null || mktemp -d -t sl 2>/dev/null) || exec "${SHELL:-/bin/sh}" -l',
    `if printf %s ${b64} | base64 -d > "$d/b" 2>/dev/null || printf %s ${b64} | base64 -D > "$d/b" 2>/dev/null; then SL_D="$d" exec /bin/sh "$d/b"; fi`,
    'rm -rf "$d"; exec "${SHELL:-/bin/sh}" -l',
  ].join('; ');
  const cmd = `exec /bin/sh -c '${inner}'`;
  return cmd.length > MAX_COMMAND ? null : cmd;
}

/** For the dialog: the script, how big the command is, and anything worth saying about it. */
function preview(cfg, ctx = {}) {
  const c = normalize({ ...cfg, enabled: true });
  const script = bootScript(c, ctx);
  const command = bootstrapCommand(c, ctx);
  const size = command ? command.length : Buffer.from(script).toString('base64').length;
  const warnings = [];
  if (!command) warnings.push(`Too large to send (${Math.round(size / 1024)} KB, the limit is ${MAX_COMMAND / 1024} KB) — trim the aliases or extra lines.`);
  if (c.prompt === 'powerline' || /agnoster|powerlevel|p10k/i.test(c.omzTheme)) {
    warnings.push('This prompt draws Powerline glyphs: pick a Powerline or Nerd Font in Settings → Font family, or they show as boxes.');
  }
  return { script, size, ok: !!command, warnings };
}

/* ------------------------------------------------------------------ */
/* Reading this machine                                                */
/* ------------------------------------------------------------------ */

function readText(p, limit = 512 * 1024) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > limit) return '';
    return fs.readFileSync(p, 'utf8');
  } catch { return ''; }
}

/** What this machine's shell is set up with, read from its files — nothing is run. */
function detectLocal({ home = os.homedir(), env = process.env } = {}) {
  let loginShell = '';
  try { loginShell = path.basename(os.userInfo().shell || ''); } catch { /* no passwd entry */ }
  loginShell = loginShell || path.basename(env.SHELL || '') || (process.platform === 'darwin' ? 'zsh' : 'bash');
  const zdot = env.ZDOTDIR || home;
  const zshrc = readText(path.join(zdot, '.zshrc'));
  const bashrc = readText(path.join(home, '.bashrc')) + '\n' + readText(path.join(home, '.bash_profile'));
  const omzDir = env.ZSH || path.join(home, '.oh-my-zsh');
  const ohMyZsh = /oh-my-zsh\.sh/.test(zshrc) && fs.existsSync(omzDir);
  const theme = (/^[ \t]*ZSH_THEME=["']?([^"'\s#]*)/m.exec(zshrc) || [])[1] || '';
  // plugins=( … ), on one line or several, comments and all.
  const pm = /^[ \t]*plugins=\(([^)]*)\)/m.exec(zshrc);
  const plugins = pm ? pm[1].split('\n').map((l) => l.replace(/#.*/, '')).join(' ').split(/\s+/).filter((p) => /^[\w.@+][\w.@+-]*$/.test(p)) : [];
  const starshipInit = /starship\s+init/.test(zshrc + bashrc);
  const starshipPath = env.STARSHIP_CONFIG || path.join(home, '.config', 'starship.toml');
  const starshipToml = starshipInit ? readText(starshipPath, 64 * 1024) : '';
  const p10k = /powerlevel10k/.test(zshrc) || /^powerlevel10k/.test(theme);
  const ohMyPosh = /oh-my-posh\s+init/.test(zshrc + bashrc);
  const prezto = /zprezto/.test(zshrc);
  // The built-in prompt that comes closest, for servers with no framework.
  const suggestion = p10k || /agnoster|powerline/.test(theme) ? 'powerline'
    : /^(pure|spaceship|refined|lambda)/.test(theme) || starshipInit ? 'twoline'
    : 'arrow';
  return {
    loginShell,
    ohMyZsh, theme, plugins,
    starship: starshipInit, starshipToml, starshipPath: starshipInit ? starshipPath : '',
    p10k, ohMyPosh, prezto,
    suggestion,
  };
}

/** Alias lines in a file, as written: `alias ll='ls -l'`, `alias -g G='| grep'`. */
function aliasLinesIn(text) {
  return text.split('\n').map((l) => l.trim())
    .filter((l) => /^alias\s+(-[-gs]+\s+)?[^\s=]+=/.test(l) && !/^alias\s+[^=]*\$\(/.test(l));
}

/**
 * Your aliases, either from your own files (what you wrote — the default,
 * and the portable choice) or everything your shell defines once started,
 * plugins' included (which can refer to plugin functions a server will not
 * have).
 */
function importAliases({ scope = 'files', home = os.homedir(), env = process.env } = {}) {
  if (scope === 'all') {
    const shell = detectLocal({ home, env }).loginShell === 'bash' ? 'bash' : 'zsh';
    const script = shell === 'zsh' ? 'alias -L' : 'alias';
    return new Promise((resolve) => {
      execFile(shell, ['-i', '-c', script], {
        timeout: 8000, maxBuffer: 2 * 1024 * 1024,
        env: { ...env, TERM: 'dumb', POWERLEVEL9K_INSTANT_PROMPT: 'off', DISABLE_AUTO_UPDATE: 'true' },
      }, (err, stdout) => {
        // eslint-disable-next-line no-control-regex
        const lines = String(stdout || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n')
          .map((l) => l.trim()).filter((l) => /^alias\s/.test(l));
        resolve({ lines, from: `${shell} -i -c '${script}'`, error: lines.length ? null : (err?.message || 'no aliases came back') });
      });
    });
  }
  const zdot = env.ZDOTDIR || home;
  const custom = env.ZSH_CUSTOM || path.join(env.ZSH || path.join(home, '.oh-my-zsh'), 'custom');
  let customFiles = [];
  try { customFiles = fs.readdirSync(custom).filter((f) => f.endsWith('.zsh')).map((f) => path.join(custom, f)); } catch { /* no custom dir */ }
  const files = [
    path.join(zdot, '.zshrc'), path.join(home, '.bashrc'), path.join(home, '.bash_aliases'),
    path.join(home, '.aliases'), path.join(home, '.zsh_aliases'), path.join(zdot, '.zsh_aliases'),
    ...customFiles,
  ];
  const seen = new Set();
  const lines = [];
  const from = [];
  for (const f of [...new Set(files)]) {
    const found = aliasLinesIn(readText(f));
    if (found.length) from.push(f.replace(home, '~'));
    for (const l of found) if (!seen.has(l)) { seen.add(l); lines.push(l); }
  }
  return Promise.resolve({ lines, from: from.join(', '), error: lines.length ? null : 'no alias lines in your shell files' });
}

module.exports = {
  DEFAULTS, PROMPTS, COLOUR_NUM, MAX_COMMAND,
  normalize, bootScript, bootstrapCommand, preview, detectLocal, importAliases, aliasLinesIn,
};
