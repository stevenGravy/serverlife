import { state } from './state.js';
import { el } from './util.js';
import { modal, checkbox, toast } from './ui.js';

/**
 * Saying so when there is no tsh.
 *
 * Every Teleport login, and every read of a cluster, runs through `tsh`. With
 * none on the machine the app used to stay quiet about it: a badge in the
 * sidebar's corner at launch, and a login that failed with "check the proxy
 * address" — sending people to fix the one thing that was right. So the
 * absence is said out loud, twice: once at launch, and again whenever a login
 * is about to be attempted, before anything is run.
 */

const DOWNLOAD_URL = 'https://goteleport.com/download/';

/**
 * What the main process finds now — not what the last inventory refresh saw,
 * so a tsh installed or located a moment ago counts straight away.
 */
export async function tshInfo() {
  try {
    const tools = await window.api.app.tools();
    if (tools) state.toolInfo = tools;
    return tools?.tsh || null;
  } catch {
    return state.toolInfo?.tsh || state.tshInfo
      || (state.appInfo?.tshFound === false ? { found: false, path: state.appInfo.tsh, searched: [] } : null);
  }
}

/** The body both dialogs share: what is missing, where it was looked for, what to do. */
function missingBody(info, lead) {
  // A path set in Settings is the only place looked; the search list is from before it was set.
  const searched = info?.override ? [] : (info?.searched || []).filter(Boolean);
  return [
    el('div', { style: 'font-size:13px;margin-bottom:8px', text: lead }),
    info?.override
      ? el('div', { class: 'hint', style: 'color:var(--amber);margin-bottom:6px',
          text: `The path set in Settings has nothing there: ${info.override}` })
      : null,
    searched.length
      ? el('div', { class: 'hint', style: 'margin-bottom:8px' },
          el('div', { text: 'Looked in:' }),
          el('div', { style: 'font-family:var(--mono);font-size:11px;white-space:pre-wrap;word-break:break-all',
            text: searched.join('\n') }))
      : null,
    el('div', { class: 'hint',
      text: 'Install Teleport (tsh comes with it, and with Teleport Connect), then Check again. '
        + 'If tsh is somewhere unusual, Locate tsh… points ServerLife at it.' }),
  ].filter(Boolean);
}

async function locate() {
  const { locateTsh } = await import('./index.js');
  await locateTsh();
  return tshInfo();
}

/**
 * Before a login: is there a tsh to run it with?
 *
 * Resolves `true` when there is — including when it is located or installed
 * from this dialog — and `false` when the login should not go ahead. Only
 * asks when tsh is known to be missing; a status that cannot be read is not a
 * reason to block a login that may well work.
 */
export async function requireTsh(what = 'log in to a Teleport cluster') {
  let info = await tshInfo();
  if (!info || info.found !== false) return true;

  const note = el('div', { class: 'hint', style: 'margin-top:8px;color:var(--amber)' });
  const answer = await modal({
    title: 'tsh is not available',
    subtitle: 'Teleport logins run through it',
    width: 'min(560px, 94vw)',
    render: (body) => {
      body.append(...missingBody(info,
        `ServerLife can't ${what}: tsh — Teleport's command-line client — was not found on this machine, `
          + 'so there is nothing to run the login with.'),
      note);
    },
    buttons: [
      { label: 'Cancel', value: false },
      { label: 'Get Teleport…', onClick: () => { window.open(DOWNLOAD_URL); } },
      { label: 'Locate tsh…', onClick: ({ close }) => close('locate') },
      {
        label: 'Check again', class: 'primary-btn',
        onClick: async ({ close }) => {
          note.textContent = 'Looking…';
          info = await tshInfo();
          if (!info || info.found !== false) return close(true);
          note.textContent = 'Still not found.';
          return undefined;
        },
      },
    ],
  });

  if (answer === 'locate') {
    info = await locate();
    if (!info || info.found !== false) return true;
    toast('tsh still was not found — the login was not started.', 'error', 8000);
    return false;
  }
  return answer === true;
}

/**
 * A line for the top of the login dialog, when there is no tsh: the dialog
 * still opens — saving a cluster or copying its login command needs no tsh —
 * but it says up front that Login will not get anywhere yet.
 */
export function tshMissingBanner(info, { onFound } = {}) {
  if (!info || info.found !== false) return null;
  const banner = el('div', {
    style: 'border:1px solid var(--red, #d9534f);border-radius:var(--radius);padding:8px 10px;margin-bottom:12px;'
      + 'font-size:12px;display:flex;gap:10px;align-items:center',
  },
  el('div', { style: 'flex:1' },
    el('div', { style: 'font-weight:600;margin-bottom:2px', text: 'tsh was not found on this machine.' }),
    el('div', { style: 'opacity:.8', text: 'Login runs tsh, so it cannot work until tsh is installed or located. Saving the cluster still works.' })),
  el('button', {
    class: 'ghost-btn sm', text: 'Get Teleport…',
    onClick: () => { window.open(DOWNLOAD_URL); },
  }),
  el('button', {
    class: 'ghost-btn sm', text: 'Locate tsh…',
    onClick: async () => {
      const now = await locate();
      if (now && now.found !== false) { banner.remove(); onFound?.(); }
    },
  }));
  return banner;
}

/**
 * At launch, once: no tsh means no Teleport at all, which is worth a dialog
 * rather than a badge. Not in a second window (the first already said it),
 * and not for someone who has said they only use SSH.
 */
export async function warnIfTshMissing() {
  if (state.settings?.tshMissingNoticeOff) return;
  if (state.windowInfo?.slot && state.windowInfo.slot !== 'w1') return;
  const info = await tshInfo();
  if (!info || info.found !== false) return;

  const quiet = checkbox('Don\u2019t warn me at startup — I only use SSH here', false);
  const answer = await modal({
    title: 'tsh not found',
    subtitle: 'Teleport clusters need it; SSH hosts do not',
    width: 'min(560px, 94vw)',
    render: (body) => {
      body.append(...missingBody(info,
        'tsh — Teleport\u2019s command-line client — was not found on this machine, so no Teleport cluster '
          + 'can be logged into or listed. Hosts from ~/.ssh/config and servers saved here still connect as usual.'),
      el('div', { style: 'margin-top:10px' }, quiet));
    },
    buttons: [
      { label: 'Get Teleport…', onClick: () => { window.open(DOWNLOAD_URL); } },
      { label: 'Locate tsh…', onClick: ({ close }) => close('locate') },
      { label: 'OK', class: 'primary-btn', autofocus: true, value: 'ok' },
    ],
  });

  if (quiet.input.checked) {
    state.settings = await window.api.settings.set({ tshMissingNoticeOff: true }).catch(() => state.settings);
  }
  if (answer === 'locate') await locate();
}
