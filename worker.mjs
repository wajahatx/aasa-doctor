// The AASA Doctor as a Cloudflare Worker. `node build-worker.mjs` bundles this file with core.mjs and matcher.mjs
// into dist/worker.js, a single module that can be pasted into the dashboard's editor or deployed with wrangler.
//
//   GET /api/check?kind=universal_link|link_match&domain=example.com[&link=https://...][&page=https://...]
//
// A Worker's fetch refuses private and loopback addresses and ports other than 80 and 443, which is the network
// guard that node-io.mjs builds by hand in Node.

import { CHECKS, validDomain } from './core.mjs';

const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 8000;
const PER_MINUTE = 20;

// Browsers may call the API from these pages. Anything else is refused by the browser, not by the Worker.
const ALLOWED_ORIGINS = new Set([
  'https://wajahatx.github.io',
  'http://127.0.0.1:4720',
  'http://localhost:4720',
  'http://127.0.0.1:4730',
  'http://localhost:4730',
]);

// Best-effort rate limit, kept per isolate in memory. Cloudflare's own rate limiting rules are the real limit.
const hits = new Map();
function limited(key, now = Date.now()) {
  const recent = (hits.get(key) ?? []).filter((time) => now - time < 60_000);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 2000) {
    hits.clear();
  }
  return recent.length > PER_MINUTE;
}

async function fetchOnce(url, { maxBytes = MAX_BYTES } = {}) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.port || target.username || target.password) {
    throw new Error('Only plain https on port 443 is checked');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(target, {
      redirect: 'manual',
      signal: controller.signal,
      headers: { 'user-agent': 'aasa-doctor/0.2 (+public file check)', accept: '*/*' },
    });
    const chunks = [];
    let size = 0;
    let truncated = false;
    const reader = response.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.length;
      if (size > maxBytes) {
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size > maxBytes ? 0 : size);
    let offset = 0;
    for (const chunk of truncated ? [] : chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return {
      status: response.status,
      contentType: response.headers.get('content-type') ?? '',
      location: response.headers.get('location') ?? '',
      appleFrom: response.headers.get('apple-from') ?? '',
      cacheControl: response.headers.get('cache-control') ?? '',
      body: new TextDecoder().decode(bytes),
      truncated,
    };
  } catch (error) {
    throw new Error(error?.name === 'AbortError' ? 'Timed out' : String(error?.message ?? error));
  } finally {
    clearTimeout(timer);
  }
}

function json(request, status, body) {
  const origin = request.headers.get('origin') ?? '';
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    vary: 'origin',
  };
  if (ALLOWED_ORIGINS.has(origin)) {
    headers['access-control-allow-origin'] = origin;
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      const origin = request.headers.get('origin') ?? '';
      return new Response(null, {
        status: 204,
        headers: ALLOWED_ORIGINS.has(origin)
          ? { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400', vary: 'origin' }
          : {},
      });
    }
    if (request.method !== 'GET') {
      return json(request, 405, { error: 'Only GET is served' });
    }
    if (url.pathname === '/' || url.pathname === '/health') {
      return json(request, 200, {
        name: 'aasa-doctor',
        usage: 'GET /api/check?kind=universal_link|link_match&domain=example.com[&link=https://...][&page=https://...]',
        source: 'https://github.com/wajahatx/aasa-doctor',
      });
    }
    if (url.pathname !== '/api/check') {
      return json(request, 404, { error: 'Not found' });
    }
    const kind = url.searchParams.get('kind') ?? '';
    const check = Object.hasOwn(CHECKS, kind) ? CHECKS[kind] : null;
    if (!check) {
      return json(request, 400, { error: `kind must be one of ${Object.keys(CHECKS).join(', ')}` });
    }
    const domain = validDomain(url.searchParams.get('domain'));
    if (!domain) {
      return json(request, 400, { error: 'domain must be a public domain name such as example.com (no IP address, port or path)' });
    }
    const link = (url.searchParams.get('link') ?? '').slice(0, 500);
    const page = (url.searchParams.get('page') ?? '').slice(0, 500);
    if (kind === 'link_match' && !link) {
      return json(request, 400, { error: 'link_match needs a link, a full https address such as https://example.com/open' });
    }
    if (limited(request.headers.get('cf-connecting-ip') ?? 'unknown')) {
      return json(request, 429, { error: 'Too many checks. Wait a minute.' });
    }
    try {
      return json(request, 200, await check(domain, { link, page }, { fetchOnce }));
    } catch (error) {
      return json(request, 500, { error: 'The check failed', detail: String(error?.message ?? error).slice(0, 120) });
    }
  },
};
