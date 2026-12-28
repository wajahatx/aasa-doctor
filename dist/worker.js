// AASA Doctor Worker. Built from matcher.mjs, core.mjs and worker.mjs by build-worker.mjs. Do not edit by hand.

// ---- matcher.mjs ----
// Which links an apple-app-site-association file opens the app for. Pure functions with no imports, so the
// same code runs in Node (the server) and in the browser (the Pages demo).
//
// The rules follow Apple's documentation of the "components" format ("Supporting associated domains"):
// each entry of `components` may hold a path pattern "/", a query pattern "?", a fragment pattern "#",
// `exclude`, `caseSensitive` and `percentEncoded`, with `*` matching any run of characters and `?` one
// character. Entries are tried in order and the first match decides. The older `paths` list is read too.
// This is a reading of the documented rules, not Apple's code: check a link on a device before you rely on it.

const KNOWN_KEYS = new Set(['/', '?', '#', 'exclude', 'caseSensitive', 'percentEncoded', 'comment']);

/** globToRegExp turns an Apple pattern into a RegExp: `*` is any run of characters, `?` is one character. */
function globToRegExp(pattern, caseSensitive = true) {
  const body = String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${body}$`, caseSensitive ? 's' : 'si');
}

function decode(text, percentEncoded) {
  if (percentEncoded === false) {
    return text;
  }
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function queryMap(query, percentEncoded) {
  const map = new Map();
  for (const pair of query.split('&')) {
    if (!pair) {
      continue;
    }
    const at = pair.indexOf('=');
    const key = decode(at < 0 ? pair : pair.slice(0, at), percentEncoded);
    const value = decode(at < 0 ? '' : pair.slice(at + 1), percentEncoded);
    if (!map.has(key)) {
      map.set(key, value);
    }
  }
  return map;
}

/** componentMatches says whether one entry of `components` matches the link's path, query and fragment. */
function componentMatches(component, parts, defaults = {}) {
  const caseSensitive = component.caseSensitive ?? defaults.caseSensitive ?? true;
  const percentEncoded = component.percentEncoded ?? defaults.percentEncoded ?? true;
  if (typeof component['/'] === 'string') {
    if (!globToRegExp(component['/'], caseSensitive).test(decode(parts.path, percentEncoded))) {
      return false;
    }
  }
  if (component['?'] !== undefined) {
    const pattern = component['?'];
    if (typeof pattern === 'string') {
      if (!globToRegExp(pattern, caseSensitive).test(decode(parts.query, percentEncoded))) {
        return false;
      }
    } else if (pattern && typeof pattern === 'object') {
      const map = queryMap(parts.query, percentEncoded);
      for (const [key, valuePattern] of Object.entries(pattern)) {
        if (!map.has(key) || !globToRegExp(String(valuePattern), caseSensitive).test(map.get(key))) {
          return false;
        }
      }
    }
  }
  if (typeof component['#'] === 'string') {
    if (!globToRegExp(component['#'], caseSensitive).test(decode(parts.fragment, percentEncoded))) {
      return false;
    }
  }
  return true;
}

/** partsOf splits a URL into the pieces the patterns are compared with, or returns null. */
function partsOf(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return null;
  }
  return {
    host: url.hostname.toLowerCase(),
    path: url.pathname,
    query: url.search.replace(/^\?/, ''),
    fragment: url.hash.replace(/^#/, ''),
  };
}

function appsOf(detail) {
  const ids = Array.isArray(detail?.appIDs) ? detail.appIDs : detail?.appID ? [detail.appID] : [];
  return ids.map((id) => String(id).slice(0, 80));
}

function evaluateDetail(detail, parts) {
  const apps = appsOf(detail);
  const notes = [];
  if (Array.isArray(detail?.components)) {
    const defaults = detail.defaults ?? {};
    for (const [index, component] of detail.components.entries()) {
      for (const key of Object.keys(component ?? {})) {
        if (!KNOWN_KEYS.has(key) && !notes.some((note) => note.includes(`"${key}"`))) {
          notes.push(`The key "${String(key).slice(0, 30)}" in components is not one Apple documents, so it was not evaluated.`);
        }
      }
      if (component && componentMatches(component, parts, defaults)) {
        return component.exclude === true
          ? { apps, handled: false, excluded: true, index, notes }
          : { apps, handled: true, excluded: false, index, notes };
      }
    }
    return { apps, handled: false, excluded: false, index: null, notes };
  }
  if (Array.isArray(detail?.paths)) {
    for (const [index, rule] of detail.paths.entries()) {
      const text = String(rule);
      const excluded = /^NOT\s+/.test(text);
      const pattern = text.replace(/^NOT\s+/, '');
      if (pattern === '*' || globToRegExp(pattern).test(decode(parts.path))) {
        return { apps, handled: !excluded, excluded, index, notes: ['This entry uses the older "paths" list.'] };
      }
    }
    return { apps, handled: false, excluded: false, index: null, notes: ['This entry uses the older "paths" list.'] };
  }
  return { apps, handled: false, excluded: false, index: null, notes: ['This entry has no "components" or "paths".'] };
}

/**
 * linkVerdict says, for an app-site-association file already parsed as JSON, whether a link opens the app.
 * `fileHost` is the host the file was read from. `page` is the page the link is tapped on, when known.
 */
function linkVerdict(aasa, link, { fileHost, page } = {}) {
  const parts = partsOf(link);
  if (!parts) {
    return { ok: false, error: 'The link must be a full http or https address.' };
  }
  const details = aasa?.applinks?.details;
  if (!Array.isArray(details) || !details.length) {
    return { ok: false, error: 'The file has no "applinks.details" list.' };
  }
  const results = details.map((detail) => evaluateDetail(detail, parts));
  const verdict = { ok: true, link: String(link).slice(0, 200), results, notes: [] };

  if (fileHost && parts.host !== fileHost) {
    verdict.notes.push(
      `The link is on ${parts.host}, but the file was read from ${fileHost}. iOS reads the file of the link's own host, so this file does not apply to the link.`,
    );
  }
  const pageParts = page ? partsOf(page) : null;
  verdict.pageHost = pageParts?.host ?? null;
  verdict.sameHost = pageParts ? pageParts.host === parts.host : null;
  if (verdict.sameHost) {
    verdict.notes.push(
      'The page the link is tapped on has the same host as the link. Per Apple, iOS does not follow a universal link tapped on a page of the same domain, so the app does not open even when the file matches (see tensorpass/aiconnect#1857).',
    );
  }
  verdict.matches = results.some((result) => result.handled);
  verdict.opensApp = verdict.matches && !verdict.sameHost && !(fileHost && parts.host !== fileHost);
  return verdict;
}

// ---- core.mjs ----
// The checks of the AASA Doctor, with no Node-only imports, so the same code runs in Node (server.mjs) and in a
// Cloudflare Worker (worker.mjs). Each check takes a domain and an `io` object with `fetchOnce(url, options)`,
// which makes one HTTPS GET, never follows a redirect, and returns { status, contentType, location, appleFrom,
// cacheControl, body, truncated }. The tests pass a fake `io`.
//
// A check reads public files of a site the visitor names: it never sends a body and never follows a redirect.


const AASA_MAX_BYTES = 128 * 1024;

// ---------------------------------------------------------------------------------------------------------------
// Which hosts the checks may call.

/** validDomain returns the lowercase host name in `input`, or null when it is not a public domain name. */
function validDomain(input) {
  const raw = String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/?#].*$/, '');
  // A colon covers ports and IPv6 literals, an at sign covers credentials.
  if (!raw || raw.length > 253 || raw.includes(':') || raw.includes('@')) {
    return null;
  }
  if (/(^|\.)(localhost|local|internal|lan|home|corp)$/.test(raw)) {
    return null;
  }
  // The last label must be letters (or punycode), which also rules out IPv4 addresses and numeric hosts.
  const label = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
  const tld = '([a-z]{2,63}|xn--[a-z0-9-]{2,59})';
  return new RegExp(`^(${label}\\.)+${tld}$`).test(raw) ? raw : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers.

// Text that comes from the checked site is data: it is cut short and stripped of control characters before it
// reaches the chat.
function clean(value, limit = 160) {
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

// ---------------------------------------------------------------------------------------------------------------
// The universal link file.

const APP_ID = /^[A-Z0-9]{10}\.[A-Za-z0-9.-]{1,155}$/;

function readAasa(body, findings) {
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    findings.push(
      finding('fail', 'The file is not valid JSON. A file Apple cannot parse means the link never opens the app.'),
    );
    return { json: null, appIDs: [], paths: [] };
  }
  const details = json?.applinks?.details;
  if (!Array.isArray(details) || !details.length) {
    findings.push(finding('fail', 'The JSON has no "applinks.details" list, so no app is tied to this domain.'));
    return { json, appIDs: [], paths: [] };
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
  return { json, appIDs: [...new Set(appIDs)], paths: [...new Set(paths)] };
}

// Reads the file the way a phone's system does: at /.well-known/, with a legacy fallback to the site root.
async function readFile(io, domain) {
  let direct = await attempt(io, `https://${domain}/.well-known/apple-app-site-association`, { maxBytes: AASA_MAX_BYTES + 1 });
  let usedLegacyPath = false;
  if (!direct.error && direct.response.status === 404) {
    const legacy = await attempt(io, `https://${domain}/apple-app-site-association`, { maxBytes: AASA_MAX_BYTES + 1 });
    if (!legacy.error && legacy.response.status === 200) {
      direct = legacy;
      usedLegacyPath = true;
    }
  }
  return { direct, usedLegacyPath };
}

async function checkUniversalLink(domain, io) {
  const findings = [];
  const { direct, usedLegacyPath } = await readFile(io, domain);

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
  return { check: 'universal_link', domain, summary: summarize(findings), findings, data: { appIDs: data.appIDs, paths: data.paths } };
}

/**
 * checkLink reads the domain's file and says whether `link` would open the app, and whether tapping it on
 * `page` (when given) would. It never fetches the link or the page.
 */
async function checkLink(domain, { link, page } = {}, io) {
  const findings = [];
  const { direct } = await readFile(io, domain);
  if (direct.error || direct.response.status !== 200) {
    findings.push(
      finding(
        'fail',
        direct.error ? `The file could not be fetched: ${direct.error}.` : `The file answers ${direct.response.status}, so no link opens the app.`,
      ),
    );
    return { check: 'link_match', domain, summary: summarize(findings), findings, data: {} };
  }
  let json;
  try {
    json = JSON.parse(direct.response.body);
  } catch {
    findings.push(finding('fail', 'The file is not valid JSON, so no link opens the app.'));
    return { check: 'link_match', domain, summary: summarize(findings), findings, data: {} };
  }
  const verdict = linkVerdict(json, link, { fileHost: domain, page });
  if (!verdict.ok) {
    findings.push(finding('fail', clean(verdict.error, 200)));
    return { check: 'link_match', domain, summary: summarize(findings), findings, data: {} };
  }
  for (const result of verdict.results) {
    const apps = result.apps.join(', ') || 'an entry with no app ID';
    if (result.handled) {
      findings.push(finding('ok', `The rules for ${apps} match the link (rule ${result.index + 1}), so the file asks iOS to open that app.`));
    } else if (result.excluded) {
      findings.push(finding('warn', `The rules for ${apps} exclude the link (rule ${result.index + 1}), so that app does not open for it.`));
    } else {
      findings.push(finding('warn', `No rule for ${apps} matches the link.`));
    }
    for (const note of result.notes) {
      findings.push(finding('info', clean(note, 200)));
    }
  }
  for (const note of verdict.notes) {
    findings.push(finding(verdict.sameHost ? 'fail' : 'warn', clean(note, 400)));
  }
  findings.push(
    finding(
      'info',
      'This applies the documented matching rules to the file. It does not test a phone: a device, the installed app and iOS itself still decide.',
    ),
  );
  return {
    check: 'link_match',
    domain,
    summary: summarize(findings),
    findings,
    data: { matches: verdict.matches, opensApp: verdict.opensApp, sameHost: verdict.sameHost },
  };
}

const CHECKS = {
  universal_link: (domain, params, io) => checkUniversalLink(domain, io),
  link_match: (domain, params, io) => checkLink(domain, params, io),
};

// ---- worker.mjs ----
// The AASA Doctor as a Cloudflare Worker. `node build-worker.mjs` bundles this file with core.mjs and matcher.mjs
// into dist/worker.js, a single module that can be pasted into the dashboard's editor or deployed with wrangler.
//
//   GET /api/check?kind=universal_link|link_match&domain=example.com[&link=https://...][&page=https://...]
//
// A Worker's fetch refuses private and loopback addresses and ports other than 80 and 443, which is the network
// guard that node-io.mjs builds by hand in Node.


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
