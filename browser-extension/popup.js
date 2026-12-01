// TaskPilot Browser Relay — popup logic
const $ = (id) => document.getElementById(id);
let LAST_TABS = {};

function send(msg) {
  return new Promise((resolve) => chrome.runtime.sendMessage(msg, (r) => resolve(r || { ok: false, error: 'no response' })));
}

function fmtAgo(ts) {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  return s < 60 ? `${s}s ago` : `${Math.floor(s / 60)}m ago`;
}

function heartbeatView(hb, autoRelay) {
  // returns { cls, status, detail }
  if (!autoRelay) return { cls: '', status: 'Auto-Relay is OFF', detail: 'Toggle it on to start polling the server.' };
  if (hb?.serverOk === false) return { cls: 'bad', status: 'Server unreachable', detail: hb.lastError || 'Is `node server.mjs` running?' };
  const map = {
    idle: { cls: 'ok', detail: 'Server connected — no pending prompt.' },
    paused: { cls: 'warn', detail: 'TaskPilot is paused (resume in the dashboard).' },
    'operator-question': { cls: 'warn', detail: 'Waiting for your answer in the dashboard.' },
    'approval-required': { cls: 'warn', detail: 'A task needs your approval in the dashboard.' },
    'no-binding': { cls: 'warn', detail: 'Auto-relay is on but no tab is bound yet.' },
    'no-live-binding': { cls: 'bad', detail: 'Bound tab closed — re-bind in the popup.' },
    busy: { cls: 'ok', detail: 'A prompt is being processed in a bound tab…' },
    delivering: { cls: 'ok', detail: 'Delivering prompt → tab #' + (hb.tabId ?? '?') + '…' },
    'response-sent': { cls: 'ok', detail: 'Response delivered to the server ✓' },
    'delivery-failed': { cls: 'bad', detail: hb.lastError || 'Delivery failed.' },
    'delivery-error': { cls: 'bad', detail: hb.lastError || 'The AI tab reported an error.' },
    'response-post-failed': { cls: 'bad', detail: hb.lastError || 'Could not post the response to the server.' },
  };
  const v = map[hb?.status] || { cls: 'ok', detail: hb?.status || '—' };
  return { cls: v.cls, status: v.detail === hb?.status ? (hb.status || '—') : v.detail, detail: v.detail };
}

async function render() {
  const { autoRelay, bindings, heartbeat: hb } = await chrome.storage.local.get({ autoRelay: false, bindings: [], heartbeat: {} });

  $('autoRelay').checked = !!autoRelay;
  const v = heartbeatView(hb, autoRelay);
  $('hbDot').className = 'dot ' + v.cls;
  $('hbStatus').textContent = v.status;
  $('hbDetail').textContent = v.detail + (hb?.lastError && hb.lastError !== v.detail ? ` · ${hb.lastError}` : '');
  $('hbDetail').title = hb?.at ? 'last update: ' + fmtAgo(hb.at) : '';

  const alive = {};
  const list = $('bindingList');
  if (!bindings.length) {
    list.innerHTML = '<div class="empty">No tabs bound. Open an AI chat tab, pick a role, and press “Bind tab”.</div>';
  } else {
    list.innerHTML = '';
    for (const b of bindings) {
      const row = document.createElement('div');
      row.className = 'binding';
      row.innerHTML = `
        <span class="role-chip role-${b.role}">${b.role}</span>
        <div class="meta"><div>${b.site}</div><div class="site">tab #${b.tabId}</div></div>
        <button class="small" data-ping="${b.tabId}">Ping</button>
        <button class="small danger" data-unbind="${b.tabId}">✕</button>`;
      list.appendChild(row);
    }
    list.querySelectorAll('[data-unbind]').forEach((btn) => {
      btn.onclick = async () => { await send({ type: 'TASKPILOT_UNBIND', tabId: Number(btn.dataset.unbind) }); render(); };
    });
    list.querySelectorAll('[data-ping]').forEach((btn) => {
      btn.onclick = async () => {
        btn.textContent = '…';
        const r = await send({ type: 'TASKPILOT_PING_TAB', tabId: Number(btn.dataset.ping) });
        btn.textContent = r?.ok ? (r.adapter || 'ok') : '✕';
        setTimeout(() => { btn.textContent = 'Ping'; }, 1600);
      };
    });
  }
  LAST_TABS = {};
}

$('autoRelay').addEventListener('change', async (e) => {
  await send({ type: 'TASKPILOT_SET_AUTORELAY', value: e.target.checked });
  render();
});

$('btnBind').addEventListener('click', async () => {
  $('bindError').style.display = 'none';
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/^https?:/i.test(tab.url || '')) {
    $('bindError').textContent = 'The active tab is not a web page.';
    $('bindError').style.display = 'block';
    return;
  }
  const r = await send({ type: 'TASKPILOT_BIND', tabId: tab.id, role: $('roleSelect').value });
  if (!r?.ok) {
    $('bindError').textContent = r?.error || 'Bind failed.';
    $('bindError').style.display = 'block';
    return;
  }
  // pre-inject the content script so the first prompt never misses
  try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] }); } catch { /* already injected */ }
  render();
});

chrome.storage.onChanged.addListener(() => render());
render();
setInterval(render, 2000); // heartbeat freshness
