// The Node side of the network: one HTTPS GET to a public host, with no redirect followed and no connection to a
// private address. Used by server.mjs. The Cloudflare Worker has its own fetchOnce (worker.mjs).

import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';

const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 8000;

/** isPrivateAddress is true for an address a public check must never connect to. */
export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v === '::' || v === '::1') {
      return true;
    }
    if (v.startsWith('::ffff:')) {
      const tail = v.slice(7);
      return net.isIPv4(tail) ? isPrivateAddress(tail) : true;
    }
    return /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff') || v.startsWith('2001:db8');
  }
  return true;
}

// The lookup the connection itself uses, so a name that resolves to a private address, or that changes its answer
// between a check and the connection, never reaches one.
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error) {
      callback(error);
      return;
    }
    if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) {
      callback(new Error('The host resolves to an address a public check does not call'));
      return;
    }
    if (options?.all) {
      callback(null, addresses);
      return;
    }
    callback(null, addresses[0].address, addresses[0].family);
  });
}

/** fetchOnce makes one HTTPS GET and never follows a redirect. The body is cut at `maxBytes`. */
export function fetchOnce(url, { maxBytes = MAX_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      reject(new Error('Not a URL'));
      return;
    }
    if (target.protocol !== 'https:' || (target.port && target.port !== '443') || target.username || target.password) {
      reject(new Error('Only plain https on port 443 is checked'));
      return;
    }
    const request = https.get(
      target,
      {
        lookup: safeLookup,
        timeout: TIMEOUT_MS,
        headers: { 'user-agent': 'aasa-doctor/0.2 (+public file check)', accept: '*/*' },
      },
      (response) => {
        const chunks = [];
        let size = 0;
        let truncated = false;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            truncated = true;
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        const finish = () =>
          resolve({
            status: response.statusCode ?? 0,
            contentType: String(response.headers['content-type'] ?? ''),
            location: String(response.headers.location ?? ''),
            appleFrom: String(response.headers['apple-from'] ?? ''),
            cacheControl: String(response.headers['cache-control'] ?? ''),
            body: Buffer.concat(chunks).toString('utf8'),
            truncated,
          });
        response.on('end', finish);
        response.on('close', finish);
        response.on('error', reject);
      },
    );
    request.on('timeout', () => request.destroy(new Error('Timed out')));
    request.on('error', reject);
  });
}

export const networkIo = { fetchOnce };
