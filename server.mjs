// A zero dependency Node server for the AASA Doctor. It serves index.html (the chat) and one endpoint:
//   GET /api/check?kind=universal_link|link_match&domain=example.com[&link=https://...][&page=https://...]
//
// Run: node server.mjs   (PORT and HOST are read from the environment; the default is 127.0.0.1:4720)
// The same checks run as a Cloudflare Worker (worker.mjs).

import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { CHECKS, validDomain } from './core.mjs';
import { networkIo } from './node-io.mjs';

const PORT = Number(process.env.PORT ?? 4720);
const HOST = process.env.HOST ?? '127.0.0.1';
const PER_MINUTE = 20;

const hits = new Map();

/** limited is true once `key` made more than PER_MINUTE requests in the last minute. */
export function limited(key, now = Date.now()) {
  const recent = (hits.get(key) ?? []).filter((time) => now - time < 60_000);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) {
    for (const [name, times] of hits) {
      if (!times.some((time) => now - time < 60_000)) {
        hits.delete(name);
      }
    }
  }
  return recent.length > PER_MINUTE;
}

function send(response, status, body, type = 'application/json; charset=utf-8') {
  response.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
}

export async function handle(request, response, io = networkIo) {
  const url = new URL(request.url ?? '/', 'http://localhost');
  if (request.method !== 'GET') {
    send(response, 405, { error: 'Only GET is served' });
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const html = await readFile(fileURLToPath(new URL('./index.html', import.meta.url)), 'utf8');
    send(response, 200, html, 'text/html; charset=utf-8');
    return;
  }
  if (url.pathname === '/matcher.mjs') {
    const js = await readFile(fileURLToPath(new URL('./matcher.mjs', import.meta.url)), 'utf8');
    send(response, 200, js, 'text/javascript; charset=utf-8');
    return;
  }
  if (url.pathname === '/api/check') {
    const kind = url.searchParams.get('kind') ?? '';
    const check = Object.hasOwn(CHECKS, kind) ? CHECKS[kind] : null;
    if (!check) {
      send(response, 400, { error: `kind must be one of ${Object.keys(CHECKS).join(', ')}` });
      return;
    }
    const domain = validDomain(url.searchParams.get('domain'));
    if (!domain) {
      send(response, 400, { error: 'domain must be a public domain name such as example.com (no IP address, port or path)' });
      return;
    }
    const link = (url.searchParams.get('link') ?? '').slice(0, 500);
    const page = (url.searchParams.get('page') ?? '').slice(0, 500);
    if (kind === 'link_match' && !link) {
      send(response, 400, { error: 'link_match needs a link, a full https address such as https://example.com/open' });
      return;
    }
    if (limited(request.socket.remoteAddress ?? 'unknown')) {
      send(response, 429, { error: 'Too many checks. Wait a minute.' });
      return;
    }
    try {
      send(response, 200, await check(domain, { link, page }, io));
    } catch (error) {
      send(response, 500, { error: 'The check failed', detail: String(error?.message ?? error).slice(0, 120) });
    }
    return;
  }
  send(response, 404, { error: 'Not found' });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  http
    .createServer((request, response) => {
      handle(request, response).catch(() => send(response, 500, { error: 'Server error' }));
    })
    .listen(PORT, HOST, () => {
      console.log(`AASA Doctor on http://${HOST}:${PORT}`);
    });
}
