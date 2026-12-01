/* Webhook Lab dashboard */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ms = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + ' s' : Math.round(n) + ' ms');
  const time = (iso) => new Date(iso).toLocaleTimeString();
  const state = { mode: 'ok', modes: {}, deliveries: [], received: [], config: {}, fresh: new Set(), open: new Set() };

  // ---------- data ----------
  async function load() {
    const s = await (await fetch('/api/state')).json();
    Object.assign(state, s);
    renderModes();
    renderFacts();
    renderDeliveries();
    renderReceived();
  }

  function connect() {
    const es = new EventSource('/events');
    es.onopen = () => { $('conn').className = 'pill live'; $('connText').textContent = 'Live'; load(); };
    es.onerror = () => { $('conn').className = 'pill down'; $('connText').textContent = 'Disconnected. Is the server running?'; };
    es.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'delivery') {
        const i = state.deliveries.findIndex((d) => d.id === msg.delivery.id);
        if (i >= 0) state.deliveries[i] = msg.delivery; else state.deliveries.unshift(msg.delivery);
        state.fresh.add(msg.delivery.id);
        renderDeliveries();
      } else if (msg.type === 'received') {
        state.received.unshift(msg.record);
        state.fresh.add(msg.record.id);
        renderReceived();
      } else if (msg.type === 'mode') {
        state.mode = msg.mode;
        renderModes();
      } else if (msg.type === 'reset') {
        state.deliveries = []; state.received = [];
        renderDeliveries(); renderReceived();
      }
    };
  }

  // ---------- render ----------
  function renderFacts() {
    const c = state.config;
    $('facts').innerHTML = [
      `<li>Signs with <b>HMAC-SHA256</b> in <code>${esc(c.signatureHeader)}</code></li>`,
      `<li>Up to <b>${c.maxAttempts} attempts</b>, <b>${c.timeoutMs / 1000}s</b> timeout each</li>`,
      `<li>Exponential backoff from <b>${c.backoffBaseMs / 1000}s</b>, honors <b>Retry-After</b></li>`,
      `<li>Retries on timeouts, network errors, <b>408 / 429 / 5xx</b> only</li>`,
      `<li>Built-in receiver: <code>${esc(c.localReceiver)}</code></li>`,
      `<li>Signing secret: <code>${esc(c.secretHint)}</code> (full value in the terminal)</li>`
    ].join('');
  }

  function renderModes() {
    $('modes').innerHTML = Object.entries(state.modes).map(([key, m]) => `
      <label class="mode ${key === state.mode ? 'active' : ''}">
        <input type="radio" name="mode" value="${key}" ${key === state.mode ? 'checked' : ''}>
        <span><div class="ml">${esc(m.label)}</div><div class="mh">${esc(m.help)}</div></span>
      </label>`).join('');
  }

  function codeClass(a) {
    if (a.error) return 'code-bad';
    if (a.status >= 200 && a.status < 300) return 'code-ok';
    if (a.status === 429) return 'code-warn';
    return 'code-bad';
  }

  function deliveryTone(d) {
    if (d.status === 'delivered') return d.attempts.length > 1 ? 't-warn' : 't-ok';
    if (d.status === 'failed') return 't-bad';
    return 't-info';
  }

  function renderDeliveries() {
    const list = state.deliveries;
    $('dCount').textContent = list.length ? list.length + ' sent' : '';
    if (!list.length) { $('deliveries').innerHTML = '<div class="empty">Nothing sent yet. Pick a receiver mode and hit <b>Send event</b>.</div>'; return; }
    $('deliveries').innerHTML = list.map((d) => {
      const busy = d.status === 'sending' || d.status === 'retrying' || d.status === 'queued';
      const label = d.status === 'delivered' && d.attempts.length > 1 ? 'delivered after retries' : d.status;
      const attempts = d.attempts.map((a, i) => {
        const result = a.error ? esc(a.error) : `${a.status}`;
        const retryNote = a.nextRetryInMs != null && (i < d.attempts.length - 1 || d.status === 'retrying')
          ? `<span class="retry">retry in ${ms(a.nextRetryInMs)}${a.retryAfter ? ' (Retry-After)' : ''}</span>` : '';
        const replayMark = d.replays && d.attemptOffset && i === d.attemptOffset ? ' <span class="retry">manual replay</span>' : '';
        return `<li><span class="n">#${a.n}</span><span class="${codeClass(a)}">${result}</span><span class="muted">${ms(a.ms)}</span>${retryNote}${replayMark}</li>`;
      }).join('') + (busy ? `<li><span class="n"></span><span class="spinner"></span><span class="muted">${d.status === 'retrying' ? 'waiting to retry' : 'sending'}...</span></li>` : '');
      const diag = d.diagnosis && d.diagnosis.level !== 'ok' && !busy
        ? `<div class="diag"><b>${esc(d.diagnosis.summary)}</b><br><span class="muted">Next step:</span> ${esc(d.diagnosis.nextStep)}</div>` : '';
      const last = d.attempts[d.attempts.length - 1];
      const isOpen = state.open.has(d.id) ? 'open' : '';
      return `<div class="item ${deliveryTone(d)} ${state.fresh.has(d.id) ? 'new' : ''}">
        <div class="item-head">
          <span><span class="item-title">${esc(d.event.type)}</span> <span class="mono muted">${esc(d.event.id)}</span></span>
          <span class="badge">${esc(label)}</span>
        </div>
        <div class="mono muted" style="margin-top:2px">POST ${esc(d.target)}</div>
        <ul class="attempts">${attempts}</ul>
        ${diag}
        <div class="row-actions">
          <button class="btn small" data-replay="${d.id}" ${busy ? 'disabled' : ''}>Replay</button>
          <details class="raw" data-id="${d.id}" ${isOpen}><summary>Payload &amp; headers</summary>
            <pre>${esc(JSON.stringify(d.event, null, 2))}</pre>
            ${last ? `<pre>${esc(Object.entries(last.requestHeaders).map(([k, v]) => k + ': ' + v).join('\n'))}</pre>` : ''}
            ${last && last.responseBody ? `<div class="small muted" style="margin-top:6px">Last response body</div><pre>${esc(last.responseBody)}</pre>` : ''}
          </details>
        </div>
      </div>`;
    }).join('');
    setTimeout(() => state.fresh.clear(), 900);
  }

  function renderReceived() {
    const list = state.received;
    $('rCount').textContent = list.length ? list.length + ' received' : '';
    if (!list.length) { $('received').innerHTML = '<div class="empty">The built-in receiver has not been called yet.</div>'; return; }
    $('received').innerHTML = list.map((r) => {
      const ok = r.status >= 200 && r.status < 300;
      const tone = r.duplicate ? 't-warn' : ok ? 't-ok' : 't-bad';
      const sig = r.signature
        ? (r.signature.valid ? '<span class="sig-ok">&#10003; signature valid</span>' : `<span class="sig-bad">&#10007; ${esc(r.signature.reason)}</span>`)
        : '';
      const isOpen = state.open.has(r.id) ? 'open' : '';
      return `<div class="item ${tone} ${state.fresh.has(r.id) ? 'new' : ''}">
        <div class="item-head">
          <span><span class="item-title">${esc(r.eventType || 'unknown')}</span> <span class="mono muted">${esc(r.eventId)}</span></span>
          <span class="badge">${r.duplicate ? 'duplicate' : 'responded ' + r.status}</span>
        </div>
        <div class="small" style="margin-top:4px">${time(r.at)} · attempt ${esc(r.attempt || '?')} · mode <span class="mono">${esc(r.mode)}</span> · ${ms(r.ms)} · ${sig}</div>
        ${r.note ? `<div class="note">${esc(r.note)}</div>` : ''}
        <details class="raw" data-id="${r.id}" ${isOpen}><summary>Raw request</summary>
          <pre>${esc(Object.entries(r.headers).map(([k, v]) => k + ': ' + v).join('\n'))}\n\n${esc(r.body)}</pre>
          <div class="small muted" style="margin-top:6px">Responded with</div><pre>${r.status} ${esc(JSON.stringify(r.response))}</pre>
        </details>
      </div>`;
    }).join('');
  }

  // ---------- actions ----------
  let toastTimer;
  function toast(msg) {
    $('toast').textContent = msg; $('toast').hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2400);
  }

  async function post(url, body) {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Request failed');
    return data;
  }

  $('send').addEventListener('click', async () => {
    try {
      await post('/api/send', { eventType: $('eventType').value, target: $('target').value.trim() || undefined });
    } catch (e) { toast(e.message); }
  });
  $('modes').addEventListener('change', async (e) => {
    if (e.target.name !== 'mode') return;
    try { await post('/api/mode', { mode: e.target.value }); toast('Receiver mode: ' + state.modes[e.target.value].label); } catch (err) { toast(err.message); }
  });
  $('reset').addEventListener('click', () => post('/api/reset').catch((e) => toast(e.message)));
  $('deliveries').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-replay]');
    if (!b) return;
    try { await post('/api/deliveries/' + b.dataset.replay + '/replay'); toast('Replaying with a fresh set of retries'); } catch (err) { toast(err.message); }
  });
  // remember which "raw" panels are open across re-renders
  document.addEventListener('toggle', (e) => {
    const d = e.target;
    if (!(d instanceof HTMLDetailsElement) || !d.dataset.id) return;
    if (d.open) state.open.add(d.dataset.id); else state.open.delete(d.dataset.id);
  }, true);

  connect();
})();
