#!/usr/bin/env node
/*
 * Webhook Lab
 * A local sandbox that plays BOTH sides of a webhook integration:
 *   - Sender:   "your platform" signs events and delivers them with retries
 *   - Receiver: "the customer's endpoint", which you can switch into failure modes
 * Watch every attempt live, see why deliveries fail, and replay them.
 *
 * Run:  node server.js        then open http://localhost:3000
 * No npm install needed (Node 18+).
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const W = require('./lib/webhooks');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const SIGNING_SECRET = process.env.SIGNING_SECRET || 'whsec_demo_' + crypto.randomBytes(12).toString('hex');
const MAX_ATTEMPTS = 4;
const ATTEMPT_TIMEOUT_MS = 4000;
const BACKOFF_BASE_MS = 1000;
const LOCAL_RECEIVER = `http://127.0.0.1:${PORT}/hooks/receive`;

// ---------- receiver failure modes ----------
const MODES = {
  ok: { label: '200 OK (healthy)', help: 'Verifies the signature, processes the event, returns 200.' },
  flaky: { label: 'Flaky (503 twice, then 200)', help: 'Fails the first two attempts of each event, then succeeds. Shows retries saving a delivery.' },
  unavailable: { label: '503 Service Unavailable', help: 'Always returns 503 with Retry-After: 1. Like an integration platform that is down.' },
  crash: { label: '500 Internal Server Error', help: 'Simulates a bug in the customer\'s handler code.' },
  ratelimit: { label: '429 Too Many Requests', help: 'Returns 429 with Retry-After: 2. The sender should wait as instructed.' },
  timeout: { label: 'Timeout (responds after 8s)', help: 'Accepts and processes the event but answers too slowly. The sender gives up after 4s and retries, so watch for duplicates.' },
  wrongsecret: { label: '401 Wrong signing secret', help: 'Receiver verifies with a different secret than the sender used, so every signature fails.' },
  gone: { label: '410 Gone', help: 'Endpoint was removed. Not retryable, so the sender stops immediately.' }
};

const state = {
  mode: 'ok',
  deliveries: [], // newest first
  received: [], // newest first
  processedEventIds: new Set(),
  flakyCounts: new Map()
};
const MAX_LOG = 100;
const clients = new Set();

function broadcast(msg) {
  const data = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of clients) res.write(data);
}
function pushCapped(arr, item) {
  arr.unshift(item);
  if (arr.length > MAX_LOG) arr.length = MAX_LOG;
}
const id = (prefix) => prefix + '_' + crypto.randomBytes(6).toString('base64url');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- sample events ----------
function buildEvent(type) {
  const now = new Date().toISOString();
  const samples = {
    'appointment.created': {
      appointment_id: 'apt_' + crypto.randomInt(1000, 9999),
      title: 'Consultation',
      starts_at: new Date(Date.now() + 86400000).toISOString(),
      customer: { name: 'Jordan Rivera', email: 'jordan.rivera@example.com' },
      conferencing: { provider: 'zoom', create_meeting: true }
    },
    'invoice.paid': {
      invoice_id: 'inv_' + crypto.randomInt(10000, 99999),
      amount_cents: 12900,
      currency: 'usd',
      customer_id: 'cus_' + crypto.randomBytes(4).toString('hex')
    },
    'contact.updated': {
      contact_id: 'con_' + crypto.randomBytes(4).toString('hex'),
      changes: { phone: { from: null, to: '+1-419-555-0142' }, tags: { added: ['vip'] } }
    }
  };
  return { id: id('evt'), type, created_at: now, data: samples[type] || samples['appointment.created'] };
}

// ---------- SENDER ----------
async function attemptDelivery(delivery, attemptNumber) {
  const rawBody = JSON.stringify(delivery.event);
  const sig = W.sign(rawBody, SIGNING_SECRET);
  const headers = {
    'content-type': 'application/json',
    'user-agent': 'WebhookLab/1.0',
    [W.SIGNATURE_HEADER]: sig.header,
    'webhook-lab-event-id': delivery.event.id,
    'webhook-lab-event-type': delivery.event.type,
    'webhook-lab-delivery-attempt': String(attemptNumber)
  };
  const started = Date.now();
  const attempt = { n: attemptNumber, at: new Date(started).toISOString(), requestHeaders: headers, timeoutMs: ATTEMPT_TIMEOUT_MS };
  try {
    const res = await fetch(delivery.target, {
      method: 'POST', headers, body: rawBody, redirect: 'manual',
      signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS)
    });
    attempt.status = res.status;
    attempt.retryAfter = res.headers.get('retry-after');
    attempt.responseBody = (await res.text()).slice(0, 2000);
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      attempt.error = `Request timed out after ${ATTEMPT_TIMEOUT_MS / 1000}s`;
    } else {
      const c = err.cause || {};
      attempt.error = [c.code, c.message || err.message].filter(Boolean).join(': ');
    }
  }
  attempt.ms = Date.now() - started;
  return attempt;
}

async function deliver(delivery) {
  delivery.status = 'sending';
  for (;;) {
    const attempt = await attemptDelivery(delivery, delivery.attempts.length + 1);
    delivery.attempts.push(attempt);
    const ok = attempt.status >= 200 && attempt.status < 300;
    const isLastAllowed = delivery.attempts.length - delivery.attemptOffset >= MAX_ATTEMPTS;
    if (ok) {
      delivery.status = 'delivered';
    } else if (!W.shouldRetry(attempt) || isLastAllowed) {
      delivery.status = 'failed';
    } else {
      attempt.nextRetryInMs = W.nextDelayMs(delivery.attempts.length - delivery.attemptOffset, attempt.retryAfter, { baseMs: BACKOFF_BASE_MS });
      delivery.status = 'retrying';
    }
    delivery.diagnosis = W.diagnose(delivery);
    broadcast({ type: 'delivery', delivery });
    if (delivery.status !== 'retrying') return;
    await sleep(attempt.nextRetryInMs);
  }
}

function startDelivery(eventType, target) {
  const delivery = {
    id: id('dlv'),
    event: buildEvent(eventType),
    target: target || LOCAL_RECEIVER,
    status: 'queued',
    attempts: [],
    attemptOffset: 0,
    createdAt: new Date().toISOString()
  };
  pushCapped(state.deliveries, delivery);
  broadcast({ type: 'delivery', delivery });
  deliver(delivery).catch((e) => console.error('delivery crashed', e));
  return delivery;
}

function replay(deliveryId) {
  const d = state.deliveries.find((x) => x.id === deliveryId);
  if (!d || d.status === 'sending' || d.status === 'retrying') return null;
  d.attemptOffset = d.attempts.length; // a manual replay gets a fresh set of retries
  d.replays = (d.replays || 0) + 1;
  broadcast({ type: 'delivery', delivery: d });
  deliver(d).catch((e) => console.error('replay crashed', e));
  return d;
}

// ---------- RECEIVER (the "customer endpoint") ----------
async function handleReceive(req, res, rawBody) {
  const started = Date.now();
  const mode = state.mode;
  const eventId = req.headers['webhook-lab-event-id'] || '';
  const record = {
    id: id('rcv'),
    at: new Date().toISOString(),
    mode,
    eventId,
    eventType: req.headers['webhook-lab-event-type'] || '',
    attempt: req.headers['webhook-lab-delivery-attempt'] || '',
    headers: req.headers,
    body: rawBody.slice(0, 4000)
  };

  const respond = (status, body, extraHeaders = {}) => {
    record.status = status;
    record.response = body;
    record.ms = Date.now() - started;
    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
      res.end(JSON.stringify(body));
    } else {
      record.note = (record.note ? record.note + ' ' : '') + 'Sender had already hung up, so it never saw this response.';
    }
    pushCapped(state.received, record);
    broadcast({ type: 'received', record });
  };

  // 1) Verify the signature exactly like a real integration should.
  const secret = mode === 'wrongsecret' ? 'whsec_the_customer_pasted_the_wrong_one' : SIGNING_SECRET;
  record.signature = W.verify(rawBody, req.headers[W.SIGNATURE_HEADER], secret);
  if (!record.signature.valid) return respond(401, { error: 'invalid_signature', message: record.signature.reason });

  // 2) Mode-specific failures that happen before processing.
  if (mode === 'gone') return respond(410, { error: 'gone', message: 'This endpoint has been removed.' });
  if (mode === 'unavailable') return respond(503, { error: 'service_unavailable', message: 'Upstream dependency is down.' }, { 'retry-after': '1' });
  if (mode === 'ratelimit') return respond(429, { error: 'rate_limited' }, { 'retry-after': '2' });
  if (mode === 'crash') return respond(500, { error: 'internal_error', message: "TypeError: Cannot read properties of undefined (reading 'email')" });
  if (mode === 'flaky') {
    const seen = (state.flakyCounts.get(eventId) || 0) + 1;
    state.flakyCounts.set(eventId, seen);
    if (seen <= 2) return respond(503, { error: 'service_unavailable', message: `Flaky failure ${seen} of 2` });
  }

  // 3) Idempotency: the same event can legitimately arrive more than once.
  if (state.processedEventIds.has(eventId)) {
    record.duplicate = true;
    record.note = 'Duplicate event ID. Already processed, so it was acknowledged without doing the work twice.';
  } else {
    state.processedEventIds.add(eventId);
  }

  // 4) Slow handler: work is done, but the response comes too late.
  if (mode === 'timeout') {
    record.note = (record.note ? record.note + ' ' : '') + 'Handler took 8s to respond.';
    await sleep(8000);
  }
  return respond(200, { received: true, duplicate: !!record.duplicate });
}

// ---------- HTTP plumbing ----------
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8']
};

function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      return fs.createReadStream(path.join(__dirname, 'public', file)).pipe(res);
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      return json(res, 200, {
        mode: state.mode, modes: MODES, deliveries: state.deliveries, received: state.received,
        config: { maxAttempts: MAX_ATTEMPTS, timeoutMs: ATTEMPT_TIMEOUT_MS, backoffBaseMs: BACKOFF_BASE_MS, localReceiver: LOCAL_RECEIVER, signatureHeader: W.SIGNATURE_HEADER, secretHint: SIGNING_SECRET.slice(0, 10) + '...' }
      });
    }
    if (req.method === 'POST' && url.pathname === '/hooks/receive') {
      return handleReceive(req, res, await readBody(req));
    }
    if (req.method === 'POST' && url.pathname === '/api/mode') {
      const { mode } = JSON.parse((await readBody(req)) || '{}');
      if (!MODES[mode]) return json(res, 400, { error: 'unknown mode' });
      state.mode = mode;
      broadcast({ type: 'mode', mode });
      return json(res, 200, { mode });
    }
    if (req.method === 'POST' && url.pathname === '/api/send') {
      const { eventType, target } = JSON.parse((await readBody(req)) || '{}');
      if (target) {
        let t;
        try { t = new URL(target); } catch (_) { return json(res, 400, { error: 'Target is not a valid URL' }); }
        if (!/^https?:$/.test(t.protocol)) return json(res, 400, { error: 'Target must be http or https' });
      }
      return json(res, 202, startDelivery(eventType || 'appointment.created', target));
    }
    const m = url.pathname.match(/^\/api\/deliveries\/([\w-]+)\/replay$/);
    if (req.method === 'POST' && m) {
      const d = replay(m[1]);
      return d ? json(res, 202, d) : json(res, 409, { error: 'Delivery not found or still in progress' });
    }
    if (req.method === 'POST' && url.pathname === '/api/reset') {
      state.deliveries.length = 0;
      state.received.length = 0;
      state.processedEventIds.clear();
      state.flakyCounts.clear();
      broadcast({ type: 'reset' });
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'Not found' });
  } catch (err) {
    json(res, err.status || 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n  Webhook Lab running at http://localhost:${PORT}\n`);
  console.log(`  Receiver endpoint: ${LOCAL_RECEIVER}`);
  console.log(`  Signing secret:    ${SIGNING_SECRET}\n`);
});
