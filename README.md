# AASA Doctor

Checks a domain's `apple-app-site-association` file and tells you whether a link opens the iPhone app, and whether tapping it on a given page will.

**Live demo:** https://wajahatx.github.io/aasa-doctor/ (a form that needs no account, and a chat that answers on your own AI account)

It started as a response to [tensorpass/aiconnect#1857](https://github.com/tensorpass/aiconnect/issues/1857): on an iPhone, the "Open in AI Wallet" button on tensorpass.app never opens the app, although the same link works from another site. The cause is a rule of iOS, not a broken file. Run against the real file, the tool shows it:

```
App file: tensorpass.app
  ok    The file is served at /.well-known/apple-app-site-association with status 200.
  ok    The Content-Type is application/json.
  ok    The file ties the domain to 77W88N7P38.app.tensorpass.aiwallet.
  info  Links that open the app: /open.
  ok    Apple's CDN holds a copy of the file, which is what iPhones read.

Link test: https://tensorpass.app/open?url=https://shop.example/   tapped on https://tensorpass.app/
  ok    The rules for 77W88N7P38.app.tensorpass.aiwallet match the link (rule 1), so the file asks iOS to open that app.
  fail  The page the link is tapped on has the same host as the link. Per Apple, iOS does not follow a universal link
        tapped on a page of the same domain, so the app does not open even when the file matches.
```

Tapped on a page of another site, the same link is reported as one that opens the app.

## What it does

| Check | Reads | Reports |
| --- | --- | --- |
| `universal_link` | `/.well-known/apple-app-site-association` on the domain (with a fallback to the old root path), and Apple's CDN copy at `app-site-association.cdn-apple.com` | Status, redirects, Content-Type, valid JSON, the form of each app ID, the link rules, the 128 KB limit, a CDN copy that is missing or different |
| `link_match` | The same file, and a link and a page you give it. It never fetches the link or the page | Whether the link matches a rule (first match wins, `exclude` honoured), whether the link is on the file's own host, and whether the page and the link share a host |

`link_match` applies the rules Apple documents for the `components` format: `/` for the path, `?` for the query (a string, or a dictionary of keys), `#` for the fragment, `exclude`, `caseSensitive` and `percentEncoded`, with `*` for any run of characters and `?` for one. The older `paths` list is read too. This is a reading of the documentation, not Apple's code. It does not test a phone, and a device, the installed app and iOS itself still decide.

## Use it

- **In a browser:** the demo above. The form calls the checks and shows the findings. The chat, built with [TensorPass AI Connect](https://github.com/tensorpass/aiconnect) Web Components, has the same two checks as tools and explains the findings on your own AI account (AI Wallet, or a web sign in).
- **As an API:** `GET https://aasa-doctor.wajahatdev1.workers.dev/api/check?kind=universal_link&domain=example.com`, or `kind=link_match&domain=example.com&link=https://example.com/open&page=https://example.com/`. It returns JSON.
- **Locally:** Node 20 or later, no dependencies.

  ```
  node server.mjs        # http://127.0.0.1:4720
  node --test core.test.mjs
  ```

## Why a server

A browser page cannot read another site's `apple-app-site-association` file, because neither the site nor Apple's CDN sends a CORS header. So the checks run on a server, either `server.mjs` in Node or `worker.mjs` as a Cloudflare Worker. `core.mjs` and `matcher.mjs` hold the logic and import nothing from Node, so both run the same code. `node build-worker.mjs` bundles them into `dist/worker.js`, one module that can be pasted into the Cloudflare dashboard or deployed with wrangler.

## Safety

The server fetches whatever domain a visitor names, so it is built to be safe to expose:

- Only a public domain name is accepted: no IP address, port, user, path, or private suffix such as `.local` or `.internal`.
- In Node, every connection resolves the name itself and refuses loopback, private, link-local, carrier-grade NAT and multicast addresses, so a public name that points at a private address, or changes its answer between two lookups, is refused (tested with `localtest.me`). On Cloudflare, a Worker's `fetch` cannot reach private addresses or ports other than 80 and 443.
- HTTPS on port 443 only, and a redirect is never followed.
- Responses are capped at 512 KB (128 KB for the app file), each request times out after 8 seconds, there is no request body, and a client may make 20 checks a minute (best effort on the Worker, kept in memory per instance).
- Text from the checked site is stripped of control characters and cut short before it reaches the chat, and the chat's system prompt tells the model to use only the tools' findings.
- This code logs and stores nothing. The Worker's own Cloudflare logs are the account owner's.
- The Worker allows browser calls only from this project's demo page and from localhost.

## What was and was not tested

- 15 unit tests with a fake network: the matcher (patterns, query dictionary, fragment, case, `exclude`, first match wins, the older `paths` list, unknown keys), the same-host rule, valid and broken app files, redirects, wrong content types, bad app IDs, a stale CDN copy, a missing file, and cleaning of text from a site.
- The built Worker bundle was run in Node against the real network: tensorpass.app (the results above), a site with no file, refused inputs, the CORS headers for the demo origin and for another origin, and the preflight.
- The Node server was run against tensorpass.app, and refused `localhost`, IP addresses, ports, `user@host`, private suffixes, an unknown check, a POST, a public name that resolves to loopback, and more than 20 requests a minute.
- **Not tested:** a live answer from the chat's AI, because that needs a connected AI Wallet or a TensorPass sign-in, and how well a model uses the tools. The form works without an AI account.
- **Not tested on a phone.** The same-host rule comes from Apple's documentation and from the report in #1857. Nothing here was checked on an iPhone.

## Related work

Checking a site's AI Connect setup in general (the site key, the domain line, the MCP server, the answer guard) is covered much more fully by [adarsh-fr/aiconnect-doctor](https://github.com/adarsh-fr/aiconnect-doctor), with a survey of 100 live sites. An early version of this project had its own site key and MCP checks. They were removed rather than duplicate that work, and this project keeps to the part that tool does not cover: the universal link file and the links it opens.

## AI models used

Claude (Anthropic) helped write the matcher, the checks, the Worker, the tests, the page and this README. The author read the code and ran the checks.

## License

MIT
