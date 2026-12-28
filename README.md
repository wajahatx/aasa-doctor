# AI Connect Doctor

A chat that checks how a site is set up for [TensorPass AI Connect](https://github.com/tensorpass/aiconnect), and explains what is wrong and how to fix it. You give it a domain. Three tools read the site's public files, and the visitor's own AI account explains the findings, through AI Wallet or a web sign in.

It exists because of problems the AI Connect issues describe:

- [#1857](https://github.com/tensorpass/aiconnect/issues/1857): on an iPhone, a button on tensorpass.app that hands the page to the app never opens it, because iOS does not follow a universal link tapped on a page of the same domain.
- [#1787](https://github.com/tensorpass/aiconnect/issues/1787) and [#1533](https://github.com/tensorpass/aiconnect/issues/1533): sites ship without their site key, or with a key the domain does not state.

## The three checks

| Tool | What it reads | What it reports |
| --- | --- | --- |
| `check_universal_link` | `/.well-known/apple-app-site-association` on the domain, and Apple's CDN copy at `app-site-association.cdn-apple.com` | Status, redirect, Content-Type, valid JSON, app ID form, link rules, size, CDN copy missing or different, and the same-domain rule |
| `check_site_key` | `/.well-known/tensorpass-site.txt`, the TXT record `_tensorpass.<domain>`, the home page and up to 6 same-site scripts | The key the page carries, the key the domain states, whether they match, and what is off without the key |
| `check_mcp_discovery` | `<link rel="mcp">` on the home page and `/.well-known/ai-catalog.json` | Whether a server card names a `streamable-http` endpoint. It does not call the endpoint |

## Run it

Node 20 or later, no dependencies.

```
node server.mjs
```

Open http://127.0.0.1:4720 in a top-level browser tab (AI Wallet does not reach a page inside an editor's preview frame), connect an AI account, and ask for `Check tensorpass.app`. `HOST` and `PORT` come from the environment.

```
node --test checks.test.mjs
```

To turn on free answers and sign in with TensorPass, add `data-site-key="tpk_..."` to the script tag in `index.html` (see the AI Connect README, "The site key"). No key is committed here.

## Why a server

A browser page cannot read another site's `apple-app-site-association` file, because neither the site nor Apple's CDN sends a CORS header. The checks therefore run on a small Node server, and the chat's tools call it at `GET /api/check?kind=...&domain=...`.

## Safety

The server fetches whatever domain a visitor names, so it is built to be safe to expose:

- Only a public domain name is accepted: no IP address, port, user, path, or private suffix such as `.local` or `.internal`.
- Every connection resolves the name itself and refuses loopback, private, link-local, carrier-grade NAT and multicast addresses, so a public name that points at a private address, or changes its answer between two lookups, is refused (tested with `localtest.me`).
- HTTPS on port 443 only. A redirect is never followed off the domain (or its `www` form). A script is read only from the same host.
- Responses are capped at 512 KB (128 KB for the app file), each request times out after 8 seconds, there is no request body, and a client may make 20 checks a minute.
- Text from the checked site is stripped of control characters and cut short before it reaches the chat, and the chat's system prompt tells the model to use only the tools' findings.
- No request or result is logged or stored. The only state is a counter per client address, kept in memory for a minute for the rate limit.

Before putting it on the public internet, run it behind a proxy that adds TLS and, if you expect traffic, a stronger rate limit that sees the real client address.

## What was and was not tested

- 14 unit tests with a fake network: valid and broken app files, redirects, wrong content types, bad app IDs, a stale CDN copy, key match and mismatch, off-site redirects and scripts, discovery through the page link and the catalog, and cleaning of text from a site.
- A live run against tensorpass.app: the app file and Apple's CDN copy pass, the domain states a site key, and the AI catalog leads to two MCP endpoints.
- Requests the server must refuse: `localhost`, IP addresses, ports, `user@host`, private suffixes, an unknown check, a POST, a public name that resolves to loopback, and more than 20 requests a minute.
- In Chrome: the page loads, `<aiconnect-chat>` is defined, takes the three tools, and the result card renders.
- **Not tested:** a full conversation with a live answer from an AI account, because that needs a connected AI Wallet or a TensorPass sign-in. The chat's system prompt and how well a model uses the tools are therefore unchecked.
- A site key set only on a page other than the home page, or loaded after the scripts the check reads, is not seen. The check says so rather than calling the site broken.
- The universal link check reads files. It cannot tell whether the app is installed or whether a link opens it on a phone.

## AI models used

Claude (Anthropic) helped write the checks, the tests, the server, the page and this README. The author read the code and ran the checks.
