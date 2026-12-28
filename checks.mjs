// The three checks of the AI Connect Doctor. Each check takes a domain and an `io` object (fetchOnce, resolveTxt),
// so the tests run them against fakes and the server runs them against the network.
//
// A check reads public files of a site the visitor names: it never sends a body, never follows a redirect to
// another host, and never reads from a private address (see safeLookup).

import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';

const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 8000;
const SCRIPT_LIMIT = 6;
const AASA_MAX_BYTES = 128 * 1024;
const KEY_PATTERN = /tpk_[A-Za-z0-9]{8,64}/g;

// ---------------------------------------------------------------------------------------------------------------
// Which hosts the checks may call.

/** validDomain returns the lowercase host name in `input`, or null when it is not a public domain name. */
export function validDomain(input) {
  const raw = String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/?#].*$/, '');
  if (!raw || raw.length > 253 || net.isIP(raw) || raw.includes(':') || raw.includes('@')) {
    return null;
  }
  if (/(^|\.)(localhost|local|internal|lan|home|corp)$/.test(raw)) {
    return null;
  }
  const label = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
  const tld = '([a-z]{2,63}|xn--[a-z0-9-]{2,59})';
  return new RegExp(`^(${label}\\.)+${tld}$`).test(raw) ? raw : null;
}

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

/**
 * fetchOnce makes one HTTPS GET to a public host and never follows a redirect. It returns the status, a few
 * headers, the body as text (cut at `maxBytes`) and the Location header of a redirect.
 */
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
        headers: { 'user-agent': 'ai-connect-doctor/0.1 (+public file check)', accept: '*/*' },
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

export const networkIo = {
  fetchOnce,
  resolveTxt: (name) => dns.promises.resolveTxt(name).then((records) => records.map((parts) => parts.join(''))),
};

// ---------------------------------------------------------------------------------------------------------------
// Helpers.

// Text that comes from the checked site is data: it is cut short and stripped of control characters before it
// reaches the chat.
export function clean(value, limit = 160) {
  return String(value ?? '')
    .replace(/[^\x20-\x7e]/g, '?')
    .slice(0, limit);
}

function finding(level, text) {
  return { level, text };
}

function summarize(findings) {
  const count = (level) => findings.filter((entry) => entry.level === level).length;
  return { ok: count('ok'), warn: count('warn'), fail: count('fail') };
}

async function attempt(io, url, options) {
  try {
    return { response: await io.fetchOnce(url, options) };
  } catch (error) {
    return { error: clean(error?.message ?? error, 120) };
  }
}

// One page request, following at most two redirects that stay on the checked domain or its www form.
async function fetchPage(io, domain, path, options) {
  const allowed = new Set([domain, `www.${domain}`, domain.replace(/^www\./, '')]);
  let url = `https://${domain}${path}`;
  for (let hop = 0; hop < 3; hop += 1) {
    const result = await attempt(io, url, options);
    if (result.error) {
      return result;
    }
    const { response } = result;
    if (response.status >= 300 && response.status < 400 && response.location) {
      let next;
      try {
        next = new URL(response.location, url);
      } catch {
        return { response };
      }
      if (next.protocol !== 'https:' || !allowed.has(next.hostname)) {
        return { response, offSite: clean(next.hostname) };
      }
      url = next.toString();
      continue;
    }
    return { response, url };
  }
  return { error: 'Too many redirects' };
}

// ---------------------------------------------------------------------------------------------------------------
// Check 1: the universal link file.

const APP_ID = /^[A-Z0-9]{10}\.[A-Za-z0-9.-]{1,155}$/;

function readAasa(body, findings) {
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    findings.push(
      finding('fail', 'The file is not valid JSON. A file Apple cannot parse means the link never opens the app.'),
    );
    return { appIDs: [], paths: [] };
  }
  const details = json?.applinks?.details;
  if (!Array.isArray(details) || !details.length) {
    findings.push(finding('fail', 'The JSON has no "applinks.details" list, so no app is tied to this domain.'));
    return { appIDs: [], paths: [] };
  }
  const appIDs = [];
  const paths = [];
  for (const detail of details) {
    const ids = Array.isArray(detail?.appIDs) ? detail.appIDs : detail?.appID ? [detail.appID] : [];
    for (const id of ids) {
      appIDs.push(clean(id, 80));
      if (typeof id !== 'string' || !APP_ID.test(id)) {
        findings.push(finding('warn', `The app ID "${clean(id, 80)}" is not in the form TEAMID.bundle.identifier.`));
      }
    }
    if (!ids.length) {
      findings.push(finding('warn', 'One entry of "details" names no app ID.'));
    }
    const rules = Array.isArray(detail?.components) ? detail.components : Array.isArray(detail?.paths) ? detail.paths : [];
    if (!rules.length) {
      findings.push(finding('warn', 'One entry has no "components" or "paths", so it opens the app for no link.'));
    }
    for (const rule of rules) {
      paths.push(clean(typeof rule === 'string' ? rule : (rule?.['/'] ?? JSON.stringify(rule)), 80));
    }
  }
  if (appIDs.length) {
    findings.push(finding('ok', `The file ties the domain to ${[...new Set(appIDs)].join(', ')}.`));
  }
  if (paths.length) {
    findings.push(finding('info', `Links that open the app: ${[...new Set(paths)].join(', ')}.`));
  }
  return { appIDs: [...new Set(appIDs)], paths: [...new Set(paths)] };
}

export async function checkUniversalLink(domain, io = networkIo) {
  const findings = [];
  let direct = await attempt(io, `https://${domain}/.well-known/apple-app-site-association`, {
    maxBytes: AASA_MAX_BYTES + 1,
  });
  let usedLegacyPath = false;
  if (!direct.error && direct.response.status === 404) {
    const legacy = await attempt(io, `https://${domain}/apple-app-site-association`, { maxBytes: AASA_MAX_BYTES + 1 });
    if (!legacy.error && legacy.response.status === 200) {
      direct = legacy;
      usedLegacyPath = true;
    }
  }

  let data = { appIDs: [], paths: [] };
  if (direct.error) {
    findings.push(finding('fail', `The file could not be fetched: ${direct.error}.`));
  } else {
    const { response } = direct;
    if (response.status >= 300 && response.status < 400) {
      findings.push(
        finding(
          'fail',
          `The file answers with a redirect (${response.status}) to ${clean(response.location)}. Apple asks for the file itself, with no redirect.`,
        ),
      );
    } else if (response.status !== 200) {
      findings.push(
        finding('fail', `The file answers ${response.status}. It must be served at /.well-known/apple-app-site-association.`),
      );
    } else {
      if (usedLegacyPath) {
        findings.push(finding('warn', 'The file is only at the old path /apple-app-site-association. Put it in /.well-known/.'));
      } else {
        findings.push(finding('ok', 'The file is served at /.well-known/apple-app-site-association with status 200.'));
      }
      if (!/^application\/json\b/i.test(response.contentType)) {
        findings.push(
          finding('warn', `The Content-Type is "${clean(response.contentType, 60) || 'missing'}", where Apple asks for application/json.`),
        );
      } else {
        findings.push(finding('ok', 'The Content-Type is application/json.'));
      }
      if (response.truncated || response.body.length > AASA_MAX_BYTES) {
        findings.push(finding('fail', 'The file is larger than 128 KB, which Apple does not accept.'));
      } else {
        data = readAasa(response.body, findings);
      }
    }
  }

  const cdn = await attempt(io, `https://app-site-association.cdn-apple.com/a/v1/${domain}`);
  if (cdn.error) {
    findings.push(finding('info', `Apple's CDN could not be read from here: ${cdn.error}.`));
  } else if (cdn.response.status === 200) {
    findings.push(finding('ok', "Apple's CDN holds a copy of the file, which is what iPhones read."));
    try {
      if (
        !direct.error &&
        direct.response.status === 200 &&
        JSON.stringify(JSON.parse(direct.response.body)) !== JSON.stringify(JSON.parse(cdn.response.body))
      ) {
        findings.push(
          finding('warn', "Apple's copy differs from the file on the site. Apple's CDN can take up to an hour to update, and phones use its copy."),
        );
      }
    } catch {
      // A file that does not parse is already reported above.
    }
  } else if (cdn.response.status === 404) {
    // With no file on the site, a missing CDN copy is expected and already follows from the failure above.
    if (!direct.error && direct.response.status === 200) {
      findings.push(
        finding('warn', "Apple's CDN has no copy of the file for this domain. iPhones may not see it until Apple fetches it."),
      );
    }
  } else {
    findings.push(finding('info', `Apple's CDN answered ${cdn.response.status}.`));
  }

  if (data.appIDs.length) {
    findings.push(
      finding(
        'info',
        'A universal link does not open the app when the page it is tapped on is on the same domain as the link. A "hand over to the app" button on this domain needs a link on another host.',
      ),
    );
  }
  return { check: 'universal_link', domain, summary: summarize(findings), findings, data };
}

// ---------------------------------------------------------------------------------------------------------------
// Check 2: the site key.

function keysIn(text) {
  return [...new Set(String(text).match(KEY_PATTERN) ?? [])];
}

export async function checkSiteKey(domain, io = networkIo) {
  const findings = [];

  const published = [];
  const file = await attempt(io, `https://${domain}/.well-known/tensorpass-site.txt`, { maxBytes: 4096 });
  if (!file.error && file.response.status === 200) {
    const match = file.response.body.match(/^tensorpass-key=(tpk_[A-Za-z0-9]{8,64})\s*$/m);
    if (match) {
      published.push(match[1]);
      findings.push(finding('ok', `The file /.well-known/tensorpass-site.txt states the key ${match[1]}.`));
    } else {
      findings.push(finding('warn', 'The file /.well-known/tensorpass-site.txt exists, but holds no line "tensorpass-key=tpk_...".'));
    }
  }
  try {
    const records = await io.resolveTxt(`_tensorpass.${domain}`);
    for (const record of records) {
      const match = record.match(/tensorpass-key=(tpk_[A-Za-z0-9]{8,64})/);
      if (match) {
        published.push(match[1]);
        findings.push(finding('ok', `The TXT record _tensorpass.${domain} states the key ${match[1]}.`));
      }
    }
  } catch {
    // No TXT record is the usual case.
  }
  if (!published.length) {
    findings.push(
      finding(
        'fail',
        'The domain states no key. Publish "tensorpass-key=<key>" in /.well-known/tensorpass-site.txt or in a TXT record named _tensorpass.<domain>. Until then the key shows "Waiting for the domain".',
      ),
    );
  }

  const page = await fetchPage(io, domain, '/');
  const inPage = [];
  const scanned = [];
  if (page.error) {
    findings.push(finding('warn', `The home page could not be read: ${page.error}.`));
  } else if (page.offSite) {
    findings.push(finding('warn', `The home page redirects to ${page.offSite}, which is not read.`));
  } else if (page.response.status !== 200) {
    findings.push(finding('warn', `The home page answers ${page.response.status}.`));
  } else {
    const html = page.response.body;
    inPage.push(...keysIn(html));
    const sources = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1]);
    const seen = new Set();
    for (const source of sources) {
      if (scanned.length >= SCRIPT_LIMIT) {
        break;
      }
      let script;
      try {
        script = new URL(source, page.url ?? `https://${domain}/`);
      } catch {
        continue;
      }
      if (script.protocol !== 'https:' || script.hostname !== new URL(page.url ?? `https://${domain}/`).hostname || seen.has(script.href)) {
        continue;
      }
      seen.add(script.href);
      const result = await attempt(io, script.href);
      scanned.push(clean(script.pathname, 80));
      if (!result.error && result.response.status === 200) {
        inPage.push(...keysIn(result.response.body));
      }
    }
    const unique = [...new Set(inPage)];
    if (unique.length) {
      findings.push(finding('ok', `The page's code carries the key ${unique.join(', ')}.`));
    } else {
      findings.push(
        finding(
          'warn',
          'No site key was found in the home page or in its first same-site scripts. Without the key, free answers, Sign in with TensorPass, Explore and the connector are off. A key set only on other pages, or loaded later, is not seen by this check.',
        ),
      );
    }
    if (unique.length && published.length) {
      if (unique.some((key) => published.includes(key))) {
        findings.push(finding('ok', 'The key in the page matches the key the domain states.'));
      } else {
        findings.push(finding('fail', 'The key in the page differs from the key the domain states.'));
      }
    } else if (unique.length && !published.length) {
      findings.push(finding('warn', 'The page carries a key, but the domain does not state it, so the site is not listed in Explore.'));
    }
  }
  return {
    check: 'site_key',
    domain,
    summary: summarize(findings),
    findings,
    data: { published: [...new Set(published)], inPage: [...new Set(inPage)], scannedScripts: scanned },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Check 3: how an app finds the site's MCP server.

function cardEntries(catalog) {
  const list = Array.isArray(catalog) ? catalog : Array.isArray(catalog?.entries) ? catalog.entries : Array.isArray(catalog?.items) ? catalog.items : [];
  return list.filter((entry) => /mcp-server-card/i.test(String(entry?.type ?? entry?.mediaType ?? '')));
}

function endpointOf(card) {
  const remotes = Array.isArray(card?.remotes) ? card.remotes : [];
  return remotes.find((remote) => /streamable/i.test(String(remote?.type)) && typeof remote?.url === 'string');
}

export async function checkMcpDiscovery(domain, io = networkIo) {
  const findings = [];
  const endpoints = [];

  const page = await fetchPage(io, domain, '/');
  let linkHref = null;
  if (!page.error && !page.offSite && page.response.status === 200) {
    const tag = page.response.body.match(/<link\b[^>]*\brel=["']mcp["'][^>]*>/i)?.[0];
    linkHref = tag?.match(/\bhref=["']([^"']+)["']/i)?.[1] ?? null;
  }
  if (linkHref) {
    findings.push(finding('ok', `The home page has <link rel="mcp" href="${clean(linkHref, 100)}">.`));
    try {
      const cardUrl = new URL(linkHref, `https://${domain}/`);
      if (cardUrl.hostname === domain || cardUrl.hostname === `www.${domain}`) {
        const card = await attempt(io, cardUrl.href);
        if (!card.error && card.response.status === 200) {
          const endpoint = endpointOf(safeJson(card.response.body));
          if (endpoint) {
            endpoints.push(clean(endpoint.url, 160));
            findings.push(finding('ok', `The server card names the endpoint ${clean(endpoint.url, 160)}.`));
          } else {
            findings.push(finding('warn', 'The server card names no "streamable-http" remote.'));
          }
        } else {
          findings.push(finding('warn', 'The server card of the page link could not be read.'));
        }
      }
    } catch {
      findings.push(finding('warn', 'The link to the server card is not a valid address.'));
    }
  } else {
    findings.push(finding('info', 'The home page has no <link rel="mcp">.'));
  }

  const catalogResult = await attempt(io, `https://${domain}/.well-known/ai-catalog.json`);
  if (catalogResult.error || catalogResult.response.status !== 200) {
    findings.push(finding('info', 'There is no /.well-known/ai-catalog.json.'));
  } else {
    const catalog = safeJson(catalogResult.response.body);
    if (!catalog) {
      findings.push(finding('fail', '/.well-known/ai-catalog.json is not valid JSON.'));
    } else {
      const entries = cardEntries(catalog);
      if (!entries.length) {
        findings.push(finding('warn', 'The AI catalog has no entry of type application/mcp-server-card+json.'));
      }
      for (const entry of entries) {
        let card = entry.data ?? null;
        if (!card && typeof entry.url === 'string') {
          try {
            const cardUrl = new URL(entry.url, `https://${domain}/`);
            if (cardUrl.hostname === domain || cardUrl.hostname === `www.${domain}`) {
              const result = await attempt(io, cardUrl.href);
              card = !result.error && result.response.status === 200 ? safeJson(result.response.body) : null;
            }
          } catch {
            card = null;
          }
        }
        const endpoint = endpointOf(card);
        if (endpoint) {
          endpoints.push(clean(endpoint.url, 160));
          findings.push(finding('ok', `The AI catalog leads to the MCP endpoint ${clean(endpoint.url, 160)}.`));
        } else {
          findings.push(finding('warn', 'An MCP server card of the AI catalog could not be read, or names no "streamable-http" remote.'));
        }
      }
    }
  }

  if (!endpoints.length) {
    findings.push(
      finding('warn', 'No MCP server was found by either route, so an app cannot offer this site\'s tools to a visitor\'s AI without the SDK.'),
    );
  }
  findings.push(finding('info', 'This check reads the discovery files only. It does not call the MCP endpoint.'));
  return { check: 'mcp_discovery', domain, summary: summarize(findings), findings, data: { endpoints: [...new Set(endpoints)] } };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export const CHECKS = {
  universal_link: checkUniversalLink,
  site_key: checkSiteKey,
  mcp_discovery: checkMcpDiscovery,
};
