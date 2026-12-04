import { state } from './state.js';
import { el } from './util.js';
import { modal, field, textInput, select, checkbox, toast, status } from './ui.js';

/**
 * My shell on servers — the dialog.
 *
 * What it edits lives in settings.shellStyle and is turned into a session's
 * bootstrap by src/main/shellstyle.js; which hosts get it is per host, per
 * cluster and global (sidebar.js shellStyleFor). This is where you say what
 * "your style" is: read off this machine where it can be (Oh My Zsh theme
 * and plugins, Starship and its config, your aliases), with a built-in
 * prompt for the servers that have none of it.
 */

/* What the built-in prompts look like, drawn in the dialog so choosing one is not a guess. */
function promptSample(preset, colour) {
  const host = el('span', { style: `color:${colour}` });
  const c = (css, text) => el('span', { style: css, text });
  const seg = (bg, fg, text) => el('span', { style: `background:${bg};color:${fg};padding:0 6px`, text });
  const sep = (fg, bg = 'transparent') => el('span', { style: `color:${fg};background:${bg}`, text: '' });
  switch (preset) {
    case 'arrow':
      host.textContent = 'web-1';
      return [c('color:#3fb950;font-weight:700', '➜ '), host, c('color:#39c5cf', ' deploy'), c('color:#4c8dff', ' git:('), c('color:#f85149', 'main'), c('color:#4c8dff', ')')];
    case 'twoline':
      host.textContent = 'ubuntu@web-1';
      return [c('color:#4c8dff', '~/deploy'), c('color:#8b949e', ' main  '), host, el('br'), c('color:#bc8cff', '❯ ')];
    case 'clean':
      host.textContent = 'ubuntu@web-1';
      return [host, c('', ':'), c('color:#4c8dff', '~/deploy'), c('color:#8b949e', ' (main)'), c('', '$ ')];
    case 'powerline':
      return [seg(colour, '#000', 'ubuntu@web-1'), sep(colour, '#4c8dff'), seg('#4c8dff', '#000', '~/deploy'), sep('#4c8dff', '#d29922'), seg('#d29922', '#000', 'main'), sep('#d29922')];
    default:
      return [c('color:var(--muted)', 'whatever the server’s own config draws')];
  }
}

const SWATCH = { red: '#f85149', amber: '#d29922', green: '#3fb950', blue: '#4c8dff', purple: '#bc8cff', cyan: '#39c5cf', pink: '#f778ba', grey: '#8b949e' };

export async function openShellStyleDialog() {
  const [{ prompts, defaults }, found] = await Promise.all([
    window.api.shellStyle.prompts(),
    window.api.shellStyle.detect().catch(() => null),
  ]);
  const cfg = { ...defaults, ...(state.settings.shellStyle || {}) };

  const enabled = checkbox('Bring my shell style to SSH and Teleport sessions', cfg.enabled);
  const shellSel = select([
    { value: 'zsh', label: 'zsh — bash where the server has no zsh' },
    { value: 'bash', label: 'bash' },
    { value: 'login', label: 'The account’s own login shell (zsh or bash)' },
  ], cfg.shell);
  const serverSel = select([
    { value: 'first', label: 'Load the server’s own startup files first, then mine' },
    { value: 'skip', label: 'Only mine — skip the account’s .zshrc / .profile' },
  ], cfg.serverConfig);
  const promptSel = select(prompts.map((p) => ({ value: p.value, label: p.label })), cfg.prompt);
  const sample = el('div', {
    class: 'ss-sample',
    style: 'font-family:var(--mono);font-size:12.5px;padding:8px 10px;margin-top:6px;border-radius:6px;background:#0d1117;color:#c9d1d9;line-height:1.6',
  });
  const drawSample = () => {
    // The host in the sample takes a colour, as it will in the terminal:
    // red is what a production host is usually given.
    sample.replaceChildren(...promptSample(promptSel.value, SWATCH.red));
  };
  promptSel.addEventListener('change', drawSample);
  drawSample();

  const omz = checkbox('Use Oh My Zsh where the server has it (~/.oh-my-zsh)', cfg.useOhMyZsh);
  const themeIn = textInput({ value: cfg.omzTheme, placeholder: 'robbyrussell, agnoster, powerlevel10k/powerlevel10k…' });
  const pluginsIn = textInput({ value: (cfg.omzPlugins || []).join(' '), placeholder: 'git kubectl docker…' });
  const starship = checkbox('Use Starship where the server has it, with my starship.toml', cfg.useStarship);
  let starshipToml = cfg.starshipToml || '';
  const starshipNote = el('div', { class: 'hint' });
  const noteStarship = () => {
    starshipNote.textContent = starshipToml
      ? `Sending your starship.toml (${(starshipToml.length / 1024).toFixed(1)} KB) — kept for the session, removed when it ends.`
      : 'No starship.toml to send — Starship’s defaults, where it is installed.';
  };
  noteStarship();

  const aliasesIn = el('textarea', {
    rows: 6, spellcheck: 'false', placeholder: "alias ll='ls -lh'\nalias k=kubectl",
    style: 'width:100%;font-family:var(--mono);font-size:11.5px',
  });
  aliasesIn.value = cfg.aliases || '';
  const aliasCount = el('span', { class: 'hint', style: 'margin-left:8px' });
  const countAliases = () => {
    const n = aliasesIn.value.split('\n').filter((l) => /^\s*alias\s/.test(l)).length;
    aliasCount.textContent = n ? `${n} alias${n === 1 ? '' : 'es'}` : '';
  };
  aliasesIn.addEventListener('input', countAliases);
  countAliases();
  const scopeSel = select([
    { value: 'files', label: 'from my own files' },
    { value: 'all', label: 'everything my shell defines (plugins’ too)' },
  ], 'files');
  const importBtn = el('button', {
    class: 'ghost-btn sm', text: 'Import from this computer',
    onClick: async () => {
      importBtn.disabled = true;
      importBtn.textContent = 'Reading…';
      try {
        const r = await window.api.shellStyle.importAliases({ scope: scopeSel.value });
        if (!r.lines.length) { toast(r.error || 'No aliases found', 'error'); return; }
        const have = new Set(aliasesIn.value.split('\n').map((l) => l.trim()));
        const add = r.lines.filter((l) => !have.has(l));
        aliasesIn.value = [aliasesIn.value.trimEnd(), ...add].filter(Boolean).join('\n');
        countAliases();
        status(`${add.length} alias${add.length === 1 ? '' : 'es'} added from ${r.from}`);
      } catch (e) { toast(e.message, 'error'); } finally {
        importBtn.disabled = false;
        importBtn.textContent = 'Import from this computer';
      }
    },
  });

  const extraIn = el('textarea', {
    rows: 4, spellcheck: 'false',
    placeholder: 'export EDITOR=vim\n[ -n "$ZSH_VERSION" ] && setopt autocd',
    style: 'width:100%;font-family:var(--mono);font-size:11.5px',
  });
  extraIn.value = cfg.extra || '';

  // What this machine is set up with, and a button to take it.
  const detected = found ? [
    `Login shell: ${found.loginShell}`,
    found.ohMyZsh ? `Oh My Zsh, theme ${found.theme || '(none)'}${found.plugins.length ? `, ${found.plugins.length} plugin${found.plugins.length === 1 ? '' : 's'}` : ''}` : null,
    found.p10k ? 'Powerlevel10k' : null,
    found.starship ? `Starship${found.starshipToml ? ' with a starship.toml' : ''}` : null,
    found.ohMyPosh ? 'Oh My Posh (not carried — no portable form)' : null,
    found.prezto ? 'Prezto (not carried — the built-in prompt stands in)' : null,
  ].filter(Boolean).join(' · ') : 'Could not read this computer’s shell files.';
  const useDetected = el('button', {
    class: 'ghost-btn sm', text: 'Use what this computer has',
    disabled: !found || null,
    onClick: () => {
      if (!found) return;
      if (found.ohMyZsh) { omz.input.checked = true; themeIn.value = found.theme; pluginsIn.value = found.plugins.join(' '); }
      if (found.starship) { starship.input.checked = true; starshipToml = found.starshipToml || ''; noteStarship(); }
      promptSel.value = found.suggestion;
      drawSample();
      if (found.loginShell === 'bash') shellSel.value = 'bash';
      status('Filled in from this computer — Save to keep it');
    },
  });

  const warnings = el('div', { class: 'hint', style: 'color:var(--amber);margin-top:6px' });
  const scriptBox = el('textarea', {
    rows: 12, readonly: true, spellcheck: 'false',
    style: 'width:100%;font-family:var(--mono);font-size:11px;display:none;margin-top:6px',
  });
  const collect = () => ({
    enabled: enabled.input.checked,
    shell: shellSel.value,
    serverConfig: serverSel.value,
    prompt: promptSel.value,
    useOhMyZsh: omz.input.checked,
    omzTheme: themeIn.value.trim(),
    omzPlugins: pluginsIn.value.split(/[\s,]+/).filter(Boolean),
    useStarship: starship.input.checked,
    starshipToml,
    aliases: aliasesIn.value,
    extra: extraIn.value,
  });
  const refreshPreview = async (show = false) => {
    const r = await window.api.shellStyle.preview(collect(), { colour: 'red' });
    warnings.textContent = r.warnings.join(' ');
    scriptBox.value = r.script;
    if (show) scriptBox.style.display = scriptBox.style.display === 'none' ? '' : 'none';
    sizeNote.textContent = `Sent with each session: ${(r.size / 1024).toFixed(1)} KB`;
  };
  const sizeNote = el('span', { class: 'hint', style: 'margin-left:8px' });
  for (const n of [promptSel, themeIn, pluginsIn, aliasesIn, extraIn, omz.input, starship.input]) {
    n.addEventListener('change', () => refreshPreview());
  }
  refreshPreview();

  const section = (title) => el('div', {
    style: 'margin:14px 0 6px;font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--text-dim)',
    text: title,
  });

  const res = await modal({
    title: 'My shell on servers',
    subtitle: 'Your prompt, theme and aliases in SSH and Teleport sessions',
    width: 'min(720px, 94vw)',
    resize: 'shellstyle',
    render: (body) => {
      body.style.overflowY = 'auto';
      body.style.maxHeight = 'calc(100vh - 170px)';
      body.append(
        enabled,
        el('div', { class: 'hint', style: 'margin:4px 0 0 24px;line-height:1.5' },
          'Nothing is installed on the server. Your startup is sent with the session into a private temporary folder, '
          + 'and removed as soon as the shell has read it. Choose per host or per cluster from a host’s menu — '
          + 'Settings › This host › Shell style. Not used for beams (their Phase’s dotfiles setup does this) or tmux sessions. '
          + 'On a Teleport node it is recorded in the audit log as the session’s command.'),
        el('div', { style: 'display:flex;align-items:center;gap:8px;margin-top:12px;padding:8px 10px;border:1px solid var(--border);border-radius:6px' },
          el('span', { class: 'hint', style: 'margin:0;flex:1', text: `On this computer: ${detected}` }),
          useDetected),
        section('Shell'),
        el('div', { class: 'field-row' }, field('Start', shellSel), field('The server’s own config', serverSel)),
        section('Prompt'),
        field('Where the server has no framework of yours', promptSel, null),
        sample,
        el('div', { style: 'margin-top:10px' }, omz),
        el('div', { class: 'field-row', style: 'margin-left:24px' },
          field('Theme', themeIn), field('Plugins', pluginsIn, 'Only the ones the server has are loaded')),
        el('div', { style: 'margin-top:6px' }, starship),
        el('div', { style: 'margin-left:24px' }, starshipNote),
        section('Aliases'),
        aliasesIn,
        el('div', { style: 'display:flex;align-items:center;gap:6px;margin-top:6px' }, importBtn, scopeSel, aliasCount),
        section('Extra lines'),
        field(null, extraIn, 'Run last, in zsh and in bash — guard a zsh-only line with [ -n "$ZSH_VERSION" ]'),
        warnings,
        el('div', { style: 'display:flex;align-items:center;margin-top:10px' },
          el('button', { class: 'ghost-btn sm', text: 'What gets sent', onClick: () => refreshPreview(true) }),
          sizeNote),
        scriptBox);
    },
    buttons: [
      { label: 'Cancel', value: null },
      { label: 'Save', class: 'primary-btn', value: 'save', autofocus: true },
    ],
  });
  if (res !== 'save') return;
  const shellStyle = collect();
  state.settings = await window.api.settings.set({ shellStyle });
  status(shellStyle.enabled
    ? 'Your shell style is on — new sessions start with it'
    : 'Saved — on only where a host or cluster says so');
}
