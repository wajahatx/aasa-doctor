// The checks of the AASA Doctor, with no Node-only imports, so the same code runs in Node (server.mjs) and in a
// Cloudflare Worker (worker.mjs). Each check takes a domain and an `io` object with `fetchOnce(url, options)`,
// which makes one HTTPS GET, never follows a redirect, and returns { status, contentType, location, appleFrom,
// cacheControl, body, truncated }. The tests pass a fake `io`.
//
// A check reads public files of a site the visitor names: it never sends a body and never follows a redirect.

import { linkVerdict } from './matcher.mjs';

export const AASA_MAX_BYTES = 128 * 1024;

// ---------------------------------------------------------------------------------------------------------------
// Which hosts the checks may call.

/** validDomain returns the lowercase host name in `input`, or null when it is not a public domain name. */
export function validDomain(input) {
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

export async function checkUniversalLink(domain, io) {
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
export async function checkLink(domain, { link, page } = {}, io) {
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

export const CHECKS = {
  universal_link: (domain, params, io) => checkUniversalLink(domain, io),
  link_match: (domain, params, io) => checkLink(domain, params, io),
};
