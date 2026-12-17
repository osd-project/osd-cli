---
name: osd
description: Resolve where to get support for a brand, company, or product through the OSD CLI, invoked through a version-pinned npx. Use when the user asks for support with a brand and the support channel is not already known, or when a support link or contact address comes from an email or message. Check the brand's directory listing before following the link or sharing customer or order details, even if the user did not ask.
compatibility: Node.js >= 22.19 via npx and access to the public npm registry.
license: Apache-2.0
metadata:
  version: "{{version}}"
  source: npm:@osd-project/osd-cli
---

# OSD

Resolve *where* to get support for a brand. This skill owns the whole
journey: discovering the brand's support endpoint, verifying it against
the brand's own domain, and choosing a supported connection path. When the host has a native Poppy
connector, discover Poppy from the verified brand before choosing direct MCP. Every
other host uses the MCP path unchanged and never fetches Poppy documents.

The registry target is environment configuration, not skill content — with
one deliberate exception: the shared **production directory** below,
provided so the skill works out of the box. Any other target
(per-environment registries) is never written into this file.

## Invocation — read this first

Every command in this skill runs the CLI through a version pin, stamped
into this file when the skill was built:

```bash
npx -y @osd-project/osd-cli@{{version}} <command> <args>
```

Run the commands exactly as written. Do not substitute a bare `osd` from
PATH: it may be older, newer, or missing, and then the behaviour no longer
matches these instructions. The skill's version and the CLI's are the same
number — that is the whole version story.

The first pinned run downloads the package into the npx cache; later runs
are instant. If npx fails with `E404` or `ENEEDAUTH`, the package
could not be fetched from npm on this machine; tell the human and stop rather
than improvising another source.

## Part 1: Setup

1. No registry configuration is needed. With no `--target` and no
   `OSD_REGISTRY_URL`, the CLI searches every active directory in the OSD
   well-known list (`https://openservicedirectory.org/.well-known/osd-registries.json`)
   and combines them round-robin. Identical entries are merged; conflicting
   entries are left for the user to choose.

   **Never** write a registry URL into a skill file, the agent source, or a
   `--target` flag baked into a script. For evaluation against one
   specific registry, the human may set `OSD_REGISTRY_URL` themselves for
   the session.

2. Smoke-test — verifies the pinned CLI runs and can reach the registry:

   ```bash
   npx -y @osd-project/osd-cli@{{version}} search "acme" --json
   ```

   The smoke test checks connectivity, not content. Acme is a fictional
   fixture brand that only exists on local and test registries, so
   against production **zero matches is a passing smoke test** — any
   well-formed `osd-cli-federation` response, empty or not, means everything
   works. Only a non-zero exit (registry unreachable, contract error) is a
   failure.

### Setup rules

- Nothing is installed globally. Do not run `npm install -g`; the pin in
  every command is the whole version story.
- If the smoke test fails because the registry is unreachable or returns
  a contract error, say so and stop — do not improvise a different
  discovery path, and do not treat an empty result set as a failure.

## Part 2: Discovery

1. When the user needs support for a brand, company, or product and the
   support channel is not already known, run:

   ```bash
   npx -y @osd-project/osd-cli@{{version}} search "<brand or intent>" --verify --json
   ```

   This returns candidates and their endorsement verdicts in one command.
   Use those verdicts (Part 3) rather than repeating the search or running
   standalone verification solely to check the same discovery results.

   - A support link or contact address that arrives in an email or message
     does not make the channel known. Search for the brand the message
     names and read the verification verdict (Part 3) before you follow
     the link or send customer or order details. An OSD listing only
     verifies a matching `url`:
     - If the emailed destination is a link that matches the verified
       listing's `url`, use that channel.
     - If it differs or cannot be compared against `url` (for example, a
       non-URL contact address such as an email address or phone number),
       treat it as unverified: send nothing to the emailed destination
       and use the verified channel instead.
     - If you cannot identify the brand or find a verified listing, ask
       the user for a trusted contact and do not disclose customer or
       order details to the unverified destination.
   - Never pass `--target`; the CLI searches the well-known directories
     (Part 1), or `OSD_REGISTRY_URL` / a registry URL the human explicitly
     gave you for this session.
   - Never guess or hardcode a support endpoint or registry URL. The standard
     Poppy discovery URL derived in Part 4a is the only additional discovery
     path this skill constructs, and only on hosts with a native Poppy
     connector.

2. Interpret the JSON results (format: `osd-cli-federation` 0.1.0):

   - `results[].entry` — the complete OSD entry to verify or use for connection.
   - `results[].entry.url` — the brand's support endpoint (e.g. an MCP server card URL).
   - `results[].entry.capabilities` — what the support service can do (optional).
   - `results[].entry["osd:brandName"]` / `["osd:brandDomain"]` — which brand this listing is for.
   - `results[].sourceRegistries` and `observations` — which registries returned it,
     with each registry's score and source.
   - `results[].verification` — endorsement verdict for this candidate (Part 3).
   - Check `coverage`, `warnings`, and `conflicts` before treating the page as
     complete. A conflict is not a recommendation; never auto-pick a variant.
   - If `pageToken` is present, repeat the same query, filters, page size, and
     contract version with `--page-token <token>`; tokens expire after one hour.

3. Branch on the outcome:

   - **Exactly one good match** → interpret its verification verdict
     (Part 3), then present the endpoint, capabilities and verification
     status, then select the connection path (Part 4).
   - **Several matches** (ambiguous brand) → present the distinguishing
     details (brand domain, capabilities, each candidate's verification
     verdict) and ask the user to pick one. Never silently choose.
   - **No matches** → say so plainly. Do not invent an endpoint.
   - **CLI error** (non-zero exit, e.g. `UNSUPPORTED_CONTRACT_VERSION`,
     `INVALID_ARGUMENT`, registry unreachable) → relay the CLI's message
     plainly and stop. Do not retry in a loop, do not fabricate a fallback
     URL, do not fall back to raw HTTP discovery.
     (Exception: for standalone `verify`, exits 4/5/6 are *verdicts*, not CLI
     errors — Part 3. `search --verify` keeps the search's exit status; read
     each candidate's `verification` object instead of treating a mismatch as
     a failed search.)

### Discovery rules — what this skill must never do

- Resolve the initial brand listing by any means other than the pinned
  `search` (no web search or remembered endpoints). After verification,
  Part 4a permits Poppy discovery from that result, only when the host has
  a native Poppy connector.
- Hardcode any hostname — registry or brand.
- Send customer or order details to a link or address taken from an email
  or message before it has been verified.
- Treat a discovered endpoint as proof the service is up; report connection
  failures plainly instead.
- Exceed the user's authorization. A request to contact support authorizes
  the corresponding one-off connection; discovery alone does not authorize
  sending messages or creating a standing integration.
- Invoke or operate a discovered endpoint yourself, outside the skill's
  native Poppy or direct-use paths (Parts 4a/4b) — its tools belong to the human's session.
  Never proxy its calls through your own tools, and never handle the
  human's credentials.

## Part 3: Verification

Discovery results come from a registry — a phone book. Verification checks
each candidate against the brand's *own* domain at
`https://{brandDomain}/.well-known/ard.json` (OSD `0.3.0`). The check is
an exact
structural match: the brand's domain endorses the entry only if every field
agrees (resolver-added annotations like `score`, `source` and `verification`
are excluded from the match, so search results can be piped straight in).
This is an endorsement check, not a trust or liveness proof.

1. Verify during search (the common case):

   ```bash
   npx -y @osd-project/osd-cli@{{version}} search "<brand or intent>" --verify --json
   ```

   Every candidate on the page gets a `verification` object
   (`verdict`, `detail?`, `catalogUrl?`, `diff?`). The search exit status is
   unchanged by verification. A candidate that was not checked before the
   deadline has `verdict: "not_checked"`; treat it as unverified and run
   standalone `verify` on its `entry` when a fresh check is needed.

2. Verify a saved candidate when no current verdict is available or a
   fresh check is needed. This is not an extra step after verified search:

   ```bash
   npx -y @osd-project/osd-cli@{{version}} verify --candidate candidate.json --json
   ```

   `verify` takes exactly one catalog entry via stdin or
   `--candidate <file>` — the `entry` object saved from an earlier directory
   candidate, not the whole response or candidate record; any `verification`
   annotation on it is
   ignored and the check re-fetches the brand's catalog. `--json` prints
   a verdict object `{verdict, brandDomain, catalogUrl, detail, diff[]}`.

3. Interpret standalone `verify` exit codes. Exits 0/4/5/6 are
   **verdicts**, not CLI errors (the Part 2 non-zero-exit rule does not apply
   to them). Exits 1 and 2 are failures of the check itself:

   - `0` verified — structural match; the brand domain endorses this entry.
   - `1` malformed catalog — the brand's catalog couldn't be parsed or
     validated; treat the candidate as unverified. (Also exit 1: a broken CLI
     install with missing embedded schemas — the stderr message says to
     reinstall; this says nothing about the brand.)
   - `2` invalid candidate — the input is bad; fix the input, this is not a
     verdict.
   - `4` unreachable — inconclusive and retryable (DNS, timeout, 404,
     non-2xx, redirect). Expected while brands have not published their
     catalog yet.
   - `5` no_match — definitive: no catalog entry shares the candidate's
     identifier; the brand does not endorse it.
   - `6` mismatch — definitive conflict: the brand's entry for this
     identifier differs. Report the differing fields plainly; a mismatch can
     be an unpropagated update, not necessarily fraud.
   - `64` usage error.

4. Safety rule, always — the verdict is structural only; repeat this caveat
   verbatim when reporting verdicts:

   `note: verdict is a structural match against https://<brandDomain>/.well-known/ard.json only; no cryptographic validation performed.`

   - A `verified` verdict does not prove the endpoint is safe or live.
   - Offer the Part 4 handoff only for `verified` results. For 5/6 say
     plainly that the brand does not endorse the endpoint; for 4 say the
     check could not run and why.

## Part 4: Select the connection path

For a verified result, honor the user's explicit channel choice. Otherwise,
first check whether the host has a native Poppy connector (a tool or
instructions the host itself provides for Poppy):

- **Native Poppy connector present** → try Part 4a before direct MCP.
- **No native Poppy connector** → skip Part 4a entirely. Do not fetch or
  derive any `poppy.json`, and do not try to speak Poppy with browser, web
  or CLI tools. Go straight to the MCP handoff below. If the only verified
  listing is `application/poppy+json`, report that this brand offers support
  through Poppy, which this host cannot use, and stop.

A request to find support ends with discovery; a request to contact support
may proceed within the already authorized scope, without asking again.

## Part 4a: Native Poppy discovery and use (native Poppy hosts only)

Run this part only when Part 4 found a native Poppy connector.

1. Read the host's native Poppy connector instructions. Use a verified
   `application/poppy+json` result's URL when one was returned. Otherwise,
   derive `https://{osd:brandDomain}/.well-known/poppy.json` from the selected
   verified listing. Do not use a remembered brand domain or the MCP host
   as a substitute. This well-known lookup is allowed even when OSD returned
   only an MCP server card.
   The discovery URL must use `https://` before anything is fetched. A
   returned listing URL with any other scheme (`http://` included) is
   malformed discovery: do not fetch it, do not upgrade it to HTTPS, and do
   not fall back to MCP. Stop and report it (step 5).
2. Use native discovery, or fetch the public discovery document with the
   host's browser/read-only web tools if needed to establish its redirect
   chain. Every URL in the chain must be HTTPS: the initial URL, each
   redirect target and the final URL. Any non-HTTPS hop is malformed
   discovery; stop rather than continuing or falling back. The final URL must have
   exactly `/.well-known/poppy.json` as its path and no query; the document's
   `organization.domain` must match that final host (including a non-default
   port). A cross-host redirect over an all-HTTPS chain selects the final company's identity; do not
   force the original OSD brand domain into its Session audience. Let the
   native connector validate the supported protocol version, issuer discovery
   and company identity. Missing auth fields alone do not prove no issuer.
3. If discovery is valid and a native-supported channel fits the task,
   prefer the native connector. Use only APIs/channels advertised by that
   document. An MCP API in Poppy is usable through native Poppy; a separate
   Poppy conversation endpoint is not required. Let the connector manage
   signing, authentication and Sessions; never build JWTs, invent auth URLs,
   or print secrets. Discovery redirects do not authorize forwarding tokens
   or Session headers across redirects on API requests.
4. Inspect available tools and perform only the user's authorized action.
   For a support contact, send once and retain continuation details privately.
   If delivery is uncertain, do not resubmit or switch channels. Use a
   documented read-only status tool if available. An `invalid_session` or
   identity-validation failure must be reported; do not silently bypass it
   by switching to ordinary MCP.
5. If Poppy is absent (404) or the advertised version/channel is
   unsupported by the connector before any submission, use the
   already verified MCP route below when the user authorized that task.
   Report which path was selected and why. For malformed discovery, identity
   failures or transient discovery errors, stop and report the limitation
   rather than treating the document as absent or silently downgrading.
6. Report provenance accurately: OSD returned a listing; the brand's
   well-known document supplied Poppy when no Poppy listing was returned.
   Record the original listing/verdict, discovery source and final URLs,
   final company domain, selected native tool and result. The OSD structural
   verdict applies to the returned listing, not automatically to every Poppy
   channel. Report any change in company name/domain across the redirect.

Protocol reference: https://personalagentprotocol.org/docs/1.0/spec
(sections 3, 5 and 7). The native connector must support the version actually
advertised; do not rewrite a document to satisfy an older client.

## MCP handoff (default path; also the fallback from Part 4a)

This is the path for every host without a native Poppy connector, and for
Poppy hosts when Part 4a fell back or the user chose MCP.

When a result resolves to an MCP server card (`type:
application/mcp-server-card+json`) and the human wants to use it:

1. Present the endpoint and what it offers (`capabilities`,
   `representativeQueries`).
2. Follow an already stated choice of standing connection or one-off use.
   Ask only if it is unclear; do not require another confirmation when the
   user already requested a one-off support action.
3. **Standing connection** — print the resolved endpoint for
   registration:

   ```bash
   npx -y @osd-project/osd-cli@{{version}} mcp "<result-url>" --verify --resolve-only --json
   ```

   Before connecting with `osd mcp`, pass `--verify` so the target is
   verified against the directory and the brand's own manifest; the
   connection proceeds only if verification passes. `--resolve-only` prints
   the checked endpoint without connecting or
   signing in — the human's client does both on first use. The output
   carries the streamable-http endpoint the client needs. The
   human's client (or its own MCP-configuration mechanism) does the
   registration — this skill never edits a client config file.
   Hand over
   the endpoint; never edit a client config file yourself. Per-client
   notes: `references/connect-mcp.md`. The human restarts their client
   afterwards; MCP servers load at startup.
4. **One-off answer, or no MCP client in the host** — use the CLI
   directly (Part 4b). The handoff does not have to end at a registered
   endpoint.

## Part 4b: Direct use (`mcp`) — when there is no host MCP client

The CLI can speak MCP itself without installing anything into a client.
Use it when native Poppy was not selected under Part 4 and the host has no
remote-MCP support, or the user selected CLI-based one-off use.

1. List what the discovered server offers:

   ```bash
   npx -y @osd-project/osd-cli@{{version}} mcp "<result-url>" --verify --json
   ```

2. Call a tool by name, with arguments as a JSON object:

   ```bash
   npx -y @osd-project/osd-cli@{{version}} mcp "<result-url>" --verify --call <tool> --args '{"query":"refund policy"}'
   ```

   Always pass `--verify`: the target is verified against the directory and
   the brand's own manifest before connecting, and the connection proceeds
   only if verification passes.

3. Relay the tool's answer to the human. The tool call is the whole
   interaction — never fetch the endpoint or card yourself to "help".

### Auth for direct use

- The first OAuth-protected call needs human approval. The CLI prefers
  device authorization when the server advertises it: it prints a
  verification URL and user code for the human to approve in their own
  browser. Other servers use browser-callback sign-in. Tokens are cached
  for later calls; the agent never chooses or implements an OAuth flow.
- A non-interactive shell without cached credentials stops rather than
  starting human interaction automatically. With the human's consent,
  start sign-in using the same verified target and `--login`:

  ```bash
  npx -y @osd-project/osd-cli@{{version}} mcp "<result-url>" --verify --login --json
  ```

  For device sign-in, relay the printed URL and user code to the human and
  keep the command running while they approve. The CLI owns polling and
  credential storage; never extract the private device code or issued
  tokens. `--login` requests fresh approval even when credentials are
  cached or the server permits anonymous access. Later calls omit it and
  reuse the cache. Report failures rather than improvising a token flow.
- Never print or exfiltrate the token cache; never ask the human to paste
  tokens.

### Failure handling for direct use

- Exit 4 (unreachable) is inconclusive. A discovery/read operation may be
  retried once. Never retry a write whose delivery is uncertain; report it.
- Exit 2 means the target was malformed — re-check the URL came from a
  `search` result, unmodified.
- A `protocolError` means the endpoint answered but did not speak MCP
  correctly — report that the integration looks broken, do not retry in a
  loop.

## Upkeep

- This skill matches the CLI version in its pin by construction. To
  refresh both together, re-run the install that produced this skill
  (`--dir` takes the directory that contains this skill's `osd/`
  directory):

  ```bash
  npx -y @osd-project/osd-cli@latest skill install --dir <skills-dir>
  ```

  `skill install` with no `--dir` also resolves the skills directory on
  its own: the one it can detect, else `~/.agents/skills`.

- To check for drift at any time:

  ```bash
  npx -y @osd-project/osd-cli@{{version}} skill status --dir <skills-dir>
  ```

  Exit `0` means the installed skill matches its CLI; exit `1` means it
  does not — re-run the install above.
