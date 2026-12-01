/*
 * Webhook Lab - core webhook logic: signing, verification, retry policy, diagnosis.
 * No dependencies. Kept separate from server.js so it can be unit tested.
 */
'use strict';
const crypto = require('node:crypto');

const SIGNATURE_HEADER = 'webhook-lab-signature';
const TOLERANCE_SECONDS = 300; // reject signatures older than 5 minutes (replay protection)

/**
 * Stripe-style signature: HMAC-SHA256 over "<timestamp>.<raw body>".
 * Header looks like:  t=1764512345,v1=5f2c...e9
 * Signing the timestamp too means an attacker can't replay an old payload later.
 */
function sign(rawBody, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return { header: `t=${timestamp},v1=${v1}`, timestamp, v1 };
}

function parseSignatureHeader(value) {
  const out = {};
  for (const part of String(value || '').split(',')) {
    const [k, v] = part.split('=');
    if (k && v) out[k.trim()] = v.trim();
  }
  return out;
}

/**
 * What a receiver should do. Returns { valid, reason }.
 * Important details: verify against the RAW body (not re-serialized JSON),
 * and compare with timingSafeEqual so the check can't be brute-forced by timing.
 */
function verify(rawBody, headerValue, secret, now = Math.floor(Date.now() / 1000)) {
  if (!headerValue) return { valid: false, reason: 'Missing signature header' };
  const { t, v1 } = parseSignatureHeader(headerValue);
  if (!t || !v1) return { valid: false, reason: 'Malformed signature header' };
  const age = now - Number(t);
  if (!Number.isFinite(age)) return { valid: false, reason: 'Bad timestamp' };
  if (Math.abs(age) > TOLERANCE_SECONDS) {
    return { valid: false, reason: `Timestamp is ${age}s old (limit ${TOLERANCE_SECONDS}s). Replay, or the server clock is wrong.` };
  }
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(v1, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: 'Signature does not match. Wrong signing secret, or the body was modified before verifying.' };
  }
  return { valid: true, reason: 'Signature valid' };
}

// ---------- retry policy ----------
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function shouldRetry(attempt) {
  if (attempt.error) return true; // timeout, connection refused, DNS failure...
  return RETRYABLE_STATUS.has(attempt.status);
}

/** Exponential backoff with jitter, but honor Retry-After when the receiver sends one. */
function nextDelayMs(attemptNumber, retryAfterHeader, { baseMs = 1000, maxMs = 30000, jitter = true } = {}) {
  if (retryAfterHeader) {
    const secs = Number(retryAfterHeader);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, maxMs);
    const date = Date.parse(retryAfterHeader);
    if (!Number.isNaN(date)) return Math.min(Math.max(0, date - Date.now()), maxMs);
  }
  const exp = baseMs * 2 ** (attemptNumber - 1);
  const j = jitter ? Math.round(exp * 0.2 * Math.random()) : 0;
  return Math.min(exp + j, maxMs);
}

// ---------- diagnosis (the support-engineer part) ----------
function diagnose(delivery) {
  const last = delivery.attempts[delivery.attempts.length - 1];
  if (!last) return null;
  if (delivery.status === 'delivered') {
    if (delivery.replays) {
      return {
        level: 'medium',
        summary: `Recovered by manual replay after ${delivery.attempts.length - 1} failed attempt(s).`,
        nextStep: 'Confirm with the customer that the event was processed once. Their handler should ignore duplicates by event ID in case an earlier attempt partly succeeded.'
      };
    }
    if (delivery.attempts.length > 1) {
      return {
        level: 'medium',
        summary: `Delivered on attempt ${delivery.attempts.length} after ${delivery.attempts.length - 1} failure(s).`,
        nextStep: 'Retries saved this one. If it keeps happening, the receiver is intermittently unhealthy; ask the customer to check their server load/uptime. Make sure they handle duplicates by event ID.'
      };
    }
    return { level: 'ok', summary: 'Delivered on the first attempt.', nextStep: 'Nothing to do.' };
  }
  const e = last.error || '';
  if (/timed out/i.test(e)) {
    return {
      level: 'high',
      summary: `Receiver did not respond within ${last.timeoutMs / 1000}s on any attempt.`,
      nextStep: 'The customer endpoint is doing too much work before responding. Best practice: return 2xx immediately, then process in the background (queue). Note: the receiver may have processed the event even though we saw a timeout, so they must de-duplicate by event ID.'
    };
  }
  if (/ECONNREFUSED/i.test(e)) return { level: 'high', summary: 'Connection refused: nothing is listening at that address.', nextStep: 'Their server is down or the URL/port is wrong. Confirm the endpoint URL in the webhook settings.' };
  if (/ENOTFOUND|EAI_AGAIN/i.test(e)) return { level: 'high', summary: 'DNS lookup failed for the endpoint host.', nextStep: 'Typo in the hostname, or their DNS record is missing. Check the URL and run nslookup on the host.' };
  if (/certificate|SSL|TLS|CERT|SELF_SIGNED/i.test(e)) return { level: 'high', summary: 'TLS/SSL handshake failed.', nextStep: 'Their certificate is expired, self-signed, or missing the intermediate chain. Check it with an SSL checker.' };
  if (e) return { level: 'high', summary: `Network error: ${e}`, nextStep: 'Check that the endpoint is reachable from the public internet (not behind a VPN or firewall allowlist).' };

  const s = last.status;
  const map = {
    400: 'Receiver rejected the payload. Their parser may expect a different schema or content type.',
    401: 'Receiver rejected the signature or credentials. Most often the customer is verifying with the wrong signing secret (rotated, copied from another environment, or has extra whitespace).',
    403: 'Receiver is blocking us. Check their firewall / IP allowlist / WAF rules.',
    404: 'Endpoint URL does not exist on their server. Check the path in the webhook settings.',
    410: 'Receiver says this endpoint is gone. We stop retrying; the subscription should be disabled or updated.',
    413: 'Payload too large for their server limits.',
    429: 'Receiver is rate limiting us. Retries honored Retry-After; if it persists they need higher limits or batching.',
    500: 'Receiver code crashed while handling the event. This is a bug on their side; share the event ID and payload so they can reproduce it.',
    502: 'Their gateway/load balancer could not reach their app server.',
    503: 'Receiver is unavailable (deploying, overloaded, or a dependency is down). Usually transient; confirm with their status page and replay once healthy.',
    504: 'Their gateway timed out waiting on their app server.'
  };
  const retried = delivery.attempts.length > 1;
  return {
    level: 'high',
    summary: `Failed with HTTP ${s}${retried ? ` after ${delivery.attempts.length} attempts` : ' (not retryable, so no retries)'}.`,
    nextStep: map[s] || (s >= 500 ? 'Server-side error on the receiver.' : 'Client error returned by the receiver; check their logs for the reason.')
  };
}

module.exports = { sign, verify, parseSignatureHeader, shouldRetry, nextDelayMs, diagnose, SIGNATURE_HEADER, TOLERANCE_SECONDS, RETRYABLE_STATUS };
