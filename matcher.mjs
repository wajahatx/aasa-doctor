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
export function globToRegExp(pattern, caseSensitive = true) {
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
export function componentMatches(component, parts, defaults = {}) {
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
export function partsOf(link) {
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
export function linkVerdict(aasa, link, { fileHost, page } = {}) {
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
