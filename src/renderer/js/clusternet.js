/**
 * "Can this network reach the cluster?", asked from the cluster's own row.
 *
 * A login that fails because the proxy is unreachable now says so (see
 * `unreachableReason` in teleport.js). The question that follows is which
 * part fails: the name, the port, TLS or Teleport itself. Answering it used
 * to mean opening Network Tools and typing the proxy in four times. The …
 * button on a logged-out cluster runs the same checks against its own proxy,
 * in order, and shows the proxy's `/webapi/ping` reply, which needs no login.
 */
import { el } from './util.js';
import { toast, contextMenu, modal } from './ui.js';

/** The proxy as host and port; 443 unless the profile names another. */
export function proxyHostPort(proxy) {
  const bare = String(proxy || '').trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^[^/@]*@/, '')
    .replace(/\/.*$/, '');
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(bare) || /^([^:]+)(?::(\d+))?$/.exec(bare);
  return m ? { host: m[1], port: Number(m[2]) || 443 } : { host: bare, port: 443 };
}

/** The … menu, opened under the button that was clicked. */
export function openClusterNetMenu(button, p) {
  const r = button.getBoundingClientRect();
  const { host, port } = proxyHostPort(p.proxy);
  contextMenu(r.left, r.bottom + 2, [
    { label: `${host}:${port}`, heading: true },
    {
      label: 'Check network…', icon: '\u21C4',
      title: 'Check DNS, the TCP port, TLS and /webapi/ping against this proxy, from this machine',
      onClick: () => openNetworkCheck(p),
    },
    {
      label: '/webapi/ping output…', icon: '{}',
      title: 'What the proxy answers on /webapi/ping. No login needed.',
      onClick: () => openPingOutput(p),
    },
    { sep: true },
    {
      label: 'Network and Certificate Tools…', icon: '\u2692',
      title: 'Open the full Network Tools with this proxy filled in',
      onClick: async () => (await import('./nettools.js')).openNetTools({ host: `${host}:${port}`, tool: 'teleport' }),
    },
  ]);
}

/* ------------------------------------------------------------------ */
/* The checks                                                          */
/* ------------------------------------------------------------------ */

const ICON = { ok: '\u2713', fail: '\u2717', skip: '\u2013', run: '\u2026' };

/**
 * Each step, run in order. A step that cannot pass because the one before it
 * failed is skipped, not run: with no DNS answer there's nothing to connect
 * to, and a port that doesn't answer makes TLS and the ping wait out their
 * own timeouts just to report the same thing.
 */
async function runChecks(host, port, onStep) {
  const steps = [
    { key: 'dns', label: 'DNS', state: 'run', detail: `Looking up ${host}…` },
    { key: 'tcp', label: `TCP ${port}`, state: 'run', detail: '' },
    { key: 'tls', label: 'TLS', state: 'run', detail: '' },
    { key: 'ping', label: '/webapi/ping', state: 'run', detail: '' },
  ];
  const set = (key, state, detail) => {
    Object.assign(steps.find((s) => s.key === key), { state, detail });
    onStep(steps);
  };
  const skipRest = (from, why) => {
    for (const s of steps.slice(steps.findIndex((x) => x.key === from))) Object.assign(s, { state: 'skip', detail: why });
    onStep(steps);
  };
  onStep(steps);
  let ping = null;

  // DNS. An IP literal has nothing to look up.
  const isIp = /^[\d.]+$|:/.test(host);
  if (isIp) set('dns', 'ok', `${host} is an address; nothing to look up`);
  else {
    const r = await window.api.net.lookup({ host }).catch((e) => ({ error: e.message }));
    const addrs = [...(r?.records?.A || []), ...(r?.records?.AAAA || [])];
    if (r?.error || !addrs.length) {
      set('dns', 'fail', r?.error || `No A or AAAA record for ${host} from ${(r?.servers || []).join(', ') || 'this machine\u2019s resolver'}`);
      skipRest('tcp', 'Skipped: nothing to connect to');
      return { steps, ping };
    }
    set('dns', 'ok', addrs.join(', '));
  }

  // TCP.
  set('tcp', 'run', `Connecting to ${host}:${port}…`);
  const pc = await window.api.net.portCheck({ host: `${host}:${port}`, timeout: 5000 }).catch((e) => ({ error: e.message }));
  const res = pc?.results?.[0];
  if (!res || res.state !== 'open') {
    const why = pc?.error
      || (res?.state === 'filtered' ? 'No answer within 5 s: dropped somewhere between here and the proxy'
        : res?.state === 'closed' ? 'Connection refused: nothing is listening on that port'
          : res?.detail || 'Could not connect');
    set('tcp', 'fail', why);
    skipRest('tls', 'Skipped: the port isn\u2019t reachable');
    return { steps, ping };
  }
  set('tcp', 'ok', `Connected in ${res.ms} ms`);

  // TLS. Reported, not required: a private CA fails verification here and
  // is still a proxy tsh can use.
  set('tls', 'run', 'Handshaking…');
  const t = await window.api.net.tlsInfo({ host, port }).catch((e) => ({ ok: false, error: e.message }));
  if (!t?.ok) {
    set('tls', 'fail', t?.error || 'Handshake failed');
    skipRest('ping', 'Skipped: no TLS');
    return { steps, ping };
  }
  const cn = t.subject?.CN || host;
  set('tls', t.authorized ? 'ok' : 'fail', t.authorized
    ? `${t.protocol}, certificate for ${cn}${t.daysLeft != null ? `, ${t.daysLeft} days left` : ''}`
    : `${t.protocol}, but the certificate doesn\u2019t verify: ${t.authorizationError}`);

  // Teleport itself.
  set('ping', 'run', 'Asking the proxy…');
  try {
    ping = await window.api.teleport.webapiPing({ proxy: `${host}:${port}`, insecure: !t.authorized });
    const pg = ping.ping || {};
    set('ping', 'ok', `${pg.cluster_name || 'cluster'} · Teleport ${pg.server_version || '?'} · ${ping.ms} ms`);
  } catch (e) {
    set('ping', 'fail', String(e.message || e));
  }
  return { steps, ping };
}

/** One line saying what the steps add up to. */
function verdict(steps, where) {
  const failed = steps.find((s) => s.state === 'fail');
  if (!failed) return { ok: true, text: `Your current network can reach ${where}, and it answers as a Teleport proxy.` };
  if (failed.key === 'tls' && steps.find((s) => s.key === 'ping').state === 'ok') {
    return { ok: true, text: `Your current network can reach ${where}. Its certificate doesn\u2019t verify on this machine, so tsh may need its CA.` };
  }
  const part = { dns: 'can\u2019t find', tcp: 'can\u2019t reach', tls: 'reaches but can\u2019t complete TLS with', ping: 'reaches but gets no Teleport answer from' }[failed.key];
  return { ok: false, text: `Your current network ${part} ${where}.` };
}

function stepRows(steps) {
  return el('div', { class: 'cn-steps' }, ...steps.map((s) => el('div', { class: `cn-step ${s.state}` },
    el('span', { class: 'cn-icon', text: ICON[s.state] }),
    el('span', { class: 'cn-label', text: s.label }),
    el('span', { class: 'cn-detail', text: s.detail || '' }))));
}

function reportText(where, steps, v) {
  return [`Network check: ${where}`, v.text, '',
    ...steps.map((s) => `${ICON[s.state]} ${s.label.padEnd(13)} ${s.detail || ''}`)].join('\n');
}

export async function openNetworkCheck(p) {
  const { host, port } = proxyHostPort(p.proxy);
  const where = `${host}:${port}`;
  let last = null;
  await modal({
    title: 'Check network',
    subtitle: where,
    width: '620px',
    render: (body, { foot }) => {
      const head = el('div', { class: 'cn-verdict', text: 'Checking from this machine\u2026' });
      const list = el('div', {});
      const extra = el('div', {});
      body.append(head, list, extra);
      const go = async () => {
        head.className = 'cn-verdict';
        head.textContent = 'Checking from this machine\u2026';
        extra.replaceChildren();
        const { steps, ping } = await runChecks(host, port, (s) => list.replaceChildren(stepRows(s)));
        const v = verdict(steps, where);
        head.className = 'cn-verdict ' + (v.ok ? 'ok' : 'fail');
        head.textContent = v.text;
        last = reportText(where, steps, v);
        if (ping) {
          extra.append(el('details', { class: 'cn-ping' },
            el('summary', { text: '/webapi/ping output' }),
            el('pre', { class: 'nt-pre', text: JSON.stringify(ping.ping, null, 2) })));
        }
      };
      foot.append(
        el('button', { class: 'ghost-btn', text: 'Run again', onClick: () => go() }),
        el('button', {
          class: 'ghost-btn', text: 'Copy report',
          onClick: () => last && navigator.clipboard.writeText(last).then(() => toast('Copied', 'success')),
        }));
      go();
      return null;
    },
    buttons: [{ label: 'Close', value: undefined, autofocus: true }],
  });
}

export async function openPingOutput(p) {
  const { host, port } = proxyHostPort(p.proxy);
  const where = `${host}:${port}`;
  let text = '';
  await modal({
    title: '/webapi/ping',
    subtitle: where,
    width: '640px',
    resize: 'cluster-webapi-ping',
    render: (body, { foot }) => {
      const line = el('div', { class: 'nt-cmd', text: `Asking https://${where}/webapi/ping\u2026` });
      const out = el('pre', { class: 'nt-pre cn-ping-out' });
      body.append(line, out);
      foot.append(el('button', {
        class: 'ghost-btn', text: 'Copy',
        onClick: () => text && navigator.clipboard.writeText(text).then(() => toast('Copied', 'success')),
      }));
      window.api.teleport.webapiPing({ proxy: where })
        .then((r) => {
          line.textContent = `${r.url} \u2014 ${r.ms} ms \u00b7 ${r.command}`;
          text = JSON.stringify(r.ping, null, 2);
          out.textContent = text;
        })
        .catch((e) => {
          const msg = String(e.message || e);
          line.textContent = `https://${where}/webapi/ping`;
          text = `Your current network can't reach ${where}: ${msg}`;
          out.textContent = text;
          out.classList.add('fail');
        });
      return null;
    },
    buttons: [
      { label: 'Check network…', onClick: ({ close }) => { close(undefined); openNetworkCheck(p); } },
      { label: 'Close', value: undefined, autofocus: true },
    ],
  });
}
