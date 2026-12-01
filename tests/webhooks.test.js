// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const W = require('../lib/webhooks');

const SECRET = 'whsec_test';
const body = JSON.stringify({ id: 'evt_1', type: 'invoice.paid' });

test('a signature made with the right secret verifies', () => {
  const { header } = W.sign(body, SECRET);
  assert.strictEqual(W.verify(body, header, SECRET).valid, true);
});

test('wrong secret is rejected', () => {
  const { header } = W.sign(body, SECRET);
  const r = W.verify(body, header, 'whsec_other');
  assert.strictEqual(r.valid, false);
  assert.match(r.reason, /Wrong signing secret/);
});

test('a modified body is rejected (re-serialized JSON breaks signatures)', () => {
  const { header } = W.sign(body, SECRET);
  const reformatted = JSON.stringify(JSON.parse(body), null, 2);
  assert.strictEqual(W.verify(reformatted, header, SECRET).valid, false);
});

test('old timestamps are rejected as replays', () => {
  const old = Math.floor(Date.now() / 1000) - 3600;
  const { header } = W.sign(body, SECRET, old);
  assert.match(W.verify(body, header, SECRET).reason, /old/);
});

test('missing or malformed header is rejected', () => {
  assert.strictEqual(W.verify(body, undefined, SECRET).valid, false);
  assert.strictEqual(W.verify(body, 'garbage', SECRET).valid, false);
});

test('retry policy: retry 5xx/429/timeouts, never 4xx like 401/404/410', () => {
  for (const s of [429, 500, 502, 503, 504]) assert.ok(W.shouldRetry({ status: s }), String(s));
  for (const s of [400, 401, 403, 404, 410]) assert.ok(!W.shouldRetry({ status: s }), String(s));
  assert.ok(W.shouldRetry({ error: 'Request timed out after 4s' }));
});

test('backoff doubles and honors Retry-After', () => {
  const o = { baseMs: 1000, jitter: false };
  assert.deepStrictEqual([1, 2, 3, 4].map((n) => W.nextDelayMs(n, null, o)), [1000, 2000, 4000, 8000]);
  assert.strictEqual(W.nextDelayMs(1, '7', o), 7000);
});

test('diagnosis explains a 401 as a signing secret problem', () => {
  const d = W.diagnose({ status: 'failed', attempts: [{ status: 401 }] });
  assert.match(d.nextStep, /signing secret/);
  assert.match(d.summary, /not retryable/);
});
