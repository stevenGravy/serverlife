import { EditorView, basicSetup } from 'codemirror';
import { EditorState, Compartment, Prec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { StreamLanguage } from '@codemirror/language';
import { openSearchPanel, gotoLine } from '@codemirror/search';
import { yaml as yamlLang } from '@codemirror/lang-yaml';
import { vim, Vim } from '@replit/codemirror-vim';
import { emacs } from '@replit/codemirror-emacs';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { python } from '@codemirror/legacy-modes/mode/python';
import { javascript, json, typescript } from '@codemirror/legacy-modes/mode/javascript';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { go } from '@codemirror/legacy-modes/mode/go';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { standardSQL } from '@codemirror/legacy-modes/mode/sql';
import { xml, html } from '@codemirror/legacy-modes/mode/xml';
import { css } from '@codemirror/legacy-modes/mode/css';
import { diff } from '@codemirror/legacy-modes/mode/diff';
import { state } from './state.js';
import { el } from './util.js';
import { modal, toast, status, confirm, select, checkbox } from './ui.js';
import { appEditorTheme } from './cmtheme.js';

/**
 * Editing a file on a server (or in a pod) — the file browser's *Edit /
 * preview*.
 *
 * It was a plain textarea: no line numbers, no search, no highlighting. Now
 * a real editor: highlighting by file type, find and replace (⌘F — with
 * regex, match case and whole word; ⌘⌥F or the panel's own field for
 * replace), go to line (⌘L / Ctrl+L), and the key bindings you already have
 * in your fingers — Standard, **Vim** or **Emacs**, chosen on the editor's own
 * bar and remembered. ⌘S saves, as does `:w` in Vim; closing with changes
 * not saved asks first.
 */

/** What to highlight a file as, from its name. */
export function languageFor(name = '', path = '') {
  const n = String(name).toLowerCase();
  const ext = n.includes('.') ? n.split('.').pop() : '';
  const legacy = (mode, label) => ({ ext: StreamLanguage.define(mode), label });
  if (['yaml', 'yml'].includes(ext)) return { ext: yamlLang(), label: 'YAML' };
  if (n === 'dockerfile' || n.startsWith('dockerfile.') || ext === 'dockerfile') return legacy(dockerFile, 'Dockerfile');
  if (['sh', 'bash', 'zsh', 'ksh', 'env'].includes(ext) || /^\.(bash|zsh)(rc|_profile|_aliases)?$|^\.profile$|^\.env/.test(n)) return legacy(shell, 'Shell');
  if (ext === 'py') return legacy(python, 'Python');
  if (ext === 'json' || ext === 'jsonc') return legacy(json, 'JSON');
  if (['js', 'mjs', 'cjs', 'jsx'].includes(ext)) return legacy(javascript, 'JavaScript');
  if (['ts', 'tsx'].includes(ext)) return legacy(typescript, 'TypeScript');
  if (ext === 'toml') return legacy(toml, 'TOML');
  if (ext === 'conf' && /nginx/.test(String(path))) return legacy(nginx, 'nginx');
  if (['ini', 'cfg', 'properties', 'conf', 'service', 'timer', 'socket'].includes(ext)) return legacy(properties, 'Config');
  if (ext === 'go') return legacy(go, 'Go');
  if (ext === 'rb') return legacy(ruby, 'Ruby');
  if (ext === 'lua') return legacy(lua, 'Lua');
  if (ext === 'sql') return legacy(standardSQL, 'SQL');
  if (['xml', 'svg', 'plist'].includes(ext)) return legacy(xml, 'XML');
  if (['html', 'htm'].includes(ext)) return legacy(html, 'HTML');
  if (ext === 'css') return legacy(css, 'CSS');
  if (['diff', 'patch'].includes(ext)) return legacy(diff, 'Diff');
  return { ext: [], label: 'Plain text' };
}

const KEYMAPS = [
  { value: 'standard', label: 'Standard keys' },
  { value: 'vim', label: 'Vim' },
  { value: 'emacs', label: 'Emacs' },
];
const keysExt = (k) => (k === 'vim' ? vim() : k === 'emacs' ? emacs() : []);

/**
 * Open `content` for editing. `save(text)` writes it back (throwing to say
 * why not); resolves once the editor is closed.
 */
export async function openFileEditor({ name, path, content, save, readOnly = false }) {
  const keysPref = KEYMAPS.some((k) => k.value === state.settings.editorKeymap) ? state.settings.editorKeymap : 'standard';
  const lang = languageFor(name, path);
  const keys = new Compartment();
  const wrap = new Compartment();
  let saved = content;
  let saving = false;
  const dirty = () => view.state.doc.toString() !== saved;

  const stateLine = el('span', { class: 'hint' });
  const where = el('span', { class: 'hint', style: 'margin-left:auto;font-family:var(--mono)' });
  const showState = () => {
    stateLine.textContent = readOnly ? 'Read only' : dirty() ? '● Unsaved changes' : 'Saved';
    stateLine.style.color = !readOnly && dirty() ? 'var(--amber)' : '';
    const pos = view.state.selection.main.head;
    const line = view.state.doc.lineAt(pos);
    where.textContent = `${lang.label} · Ln ${line.number}, Col ${pos - line.from + 1}`;
  };

  const doSave = async () => {
    if (readOnly || saving) return true;
    saving = true;
    const text = view.state.doc.toString();
    try {
      await save(text);
      saved = text;
      status('Saved ' + name);
      showState();
      return true;
    } catch (e) {
      toast(e.message, 'error');
      return false;
    } finally { saving = false; }
  };

  const view = new EditorView({
    state: EditorState.create({
      doc: content,
      extensions: [
        // Vim and Emacs bind keys basicSetup also binds, so they go first.
        keys.of(keysExt(keysPref)),
        Prec.highest(keymap.of([
          { key: 'Mod-s', preventDefault: true, run: () => { doSave(); return true; } },
          { key: 'Mod-l', preventDefault: true, run: gotoLine },
        ])),
        basicSetup,
        appEditorTheme,
        lang.ext,
        wrap.of(state.settings.editorWrap ? EditorView.lineWrapping : []),
        EditorState.readOnly.of(!!readOnly),
        EditorView.updateListener.of((u) => { if (u.docChanged || u.selectionSet) showState(); }),
        EditorView.theme({ '&': { height: '64vh', fontSize: '12.5px' }, '.cm-scroller': { fontFamily: 'var(--mono)' } }),
      ],
    }),
  });
  // `:w` (and `:wq`) in Vim save, the way they do anywhere else.
  Vim.defineEx('write', 'w', () => { doSave(); });

  const keySel = select(KEYMAPS, keysPref);
  keySel.title = 'Key bindings in this editor';
  keySel.addEventListener('change', () => {
    view.dispatch({ effects: keys.reconfigure(keysExt(keySel.value)) });
    window.api.settings.set({ editorKeymap: keySel.value }).then((s) => { if (s) state.settings = s; }).catch(() => {});
    view.focus();
  });
  const wrapBox = checkbox('Wrap', !!state.settings.editorWrap);
  wrapBox.input.addEventListener('change', () => {
    const on = wrapBox.input.checked;
    view.dispatch({ effects: wrap.reconfigure(on ? EditorView.lineWrapping : []) });
    window.api.settings.set({ editorWrap: on }).then((s) => { if (s) state.settings = s; }).catch(() => {});
    view.focus();
  });
  const bar = el('div', { style: 'display:flex;align-items:center;gap:10px;margin-bottom:8px;flex-wrap:wrap' },
    el('button', { class: 'ghost-btn sm', text: '⌕ Find / replace', title: 'Find and replace (⌘F) — regex, match case, whole word', onClick: () => { openSearchPanel(view); } }),
    el('button', { class: 'ghost-btn sm', text: 'Go to line…', title: '⌘L', onClick: () => { gotoLine(view); } }),
    keySel, wrapBox, stateLine, where);

  await modal({
    title: name, subtitle: path, width: 'min(1100px, 96vw)',
    render: (body) => {
      body.append(bar, view.dom);
      showState();
      setTimeout(() => view.focus(), 40);
    },
    buttons: [
      {
        label: 'Close',
        onClick: async ({ close }) => {
          if (!readOnly && dirty() && !(await confirm({
            title: 'Close without saving?', message: `${name} has changes that are not saved.`,
            confirmLabel: 'Close without saving', danger: true,
          }))) return;
          close(false);
        },
      },
      readOnly ? null : {
        label: 'Save', class: 'primary-btn',
        onClick: async () => { await doSave(); },
      },
      readOnly ? null : {
        label: 'Save and close',
        onClick: async ({ close }) => { if (await doSave()) close(true); },
      },
    ].filter(Boolean),
  });
  view.destroy();
  return saved !== content;
}
