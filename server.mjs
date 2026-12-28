// A zero dependency server for the AI Connect Doctor: it serves index.html and one endpoint,
// GET /api/check?kind=universal_link|site_key|mcp_discovery&domain=example.com
//
// Run: node server.mjs   (PORT and HOST are read from the environment; the default is 127.0.0.1:4720)

import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { CHECKS, validDomain } from './checks.mjs';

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

export async function handle(request, response) {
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
    if (limited(request.socket.remoteAddress ?? 'unknown')) {
      send(response, 429, { error: 'Too many checks. Wait a minute.' });
      return;
    }
    try {
      send(response, 200, await check(domain));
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
      console.log(`AI Connect Doctor on http://${HOST}:${PORT}`);
    });
}
