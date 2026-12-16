# Changelog

All notable changes to `@osd-project/osd-cli` are documented here.

Earlier versions were distributed privately as `@zendesk/osd-cli`. From the first public release the package is published on npm as `@osd-project/osd-cli`.

## 0.9.0

### Changed

- `osd search` without `--target` or `OSD_REGISTRY_URL` now queries every
  `active` directory in `https://openservicedirectory.org/.well-known/osd-registries.json`
  in parallel and combines them round-robin, instead of only
  `https://directory.zendesk.com`. Requests go to each listed
  `searchEndpoint` as-is with `federation: "none"`; identical entries merge,
  while different entries with one identifier are reported as conflicts.
- A directory is skipped with a warning when it fails, takes longer than 10
  seconds, returns a response that does not validate, or answers in another
  contract version. If every directory is skipped, the failure maps to the
  specified exit status (3 for version rejection, 4 for connectivity, 1 for
  mixed or other failures).
- List entries that are not HTTP(S) URLs, or that point at private, loopback
  or link-local addresses, are skipped with a warning. Allow private
  addresses with `--allow-private-addresses` or `OSD_ALLOW_PRIVATE=1`, for
  example to test against a local list.
- `osd mcp --verify` without `--target` checks every well-known directory in
  parallel and accepts the target if any of them lists and brand-verifies it.
  It prints which directory vouched. If none do, it reports a directory's
  real verdict (not listed, mismatch) in preference to an unreachable one.
- If the well-known list can't be loaded, both commands exit 4 (unreachable) and suggest
  `--target`. There is no built-in fallback directory. An unsupported
  `--contract-version` is still a usage error (64), checked before the list
  is fetched.
- Directory search supports opaque one-hour `--page-token` continuations,
  20-new-candidate pages, and `updates` for sources or conflicts discovered on
  later pages. Tokens are bound to the query, filters, page size, contract
  version, and directory revision. Explicit `--target` retains registry
  pagination and raw registry JSON output.
- Directory `--json` output uses the `osd-cli-federation` 0.1.0 envelope with
  candidate IDs, complete entries, source registries, per-registry score/source
  observations, coverage, warnings, conflicts, and updates. `search --verify`
  annotates candidates without changing a successful search's exit status;
  checks that exceed the 10-second verification deadline are `not_checked`.
- `--allow-local-registry` permits an explicitly selected HTTP or HTTPS
  loopback registry. Directory list and search redirects are refused.
- `OSD_WELL_KNOWN_URL` overrides the well-known list URL (for testing).
- The bundled skill no longer tells agents to set `OSD_REGISTRY_URL`.

### Added

- The `osd-directories` 0.1.0 schema used to validate the well-known list.

## Unreleased

### Changed

- The vendored OSD contracts now come from the OSD specification repository,
  `osd-project/open-service-directory` (commit `3def7fe`), instead of an
  earlier private copy. `scripts/sync-contracts.sh` and `contracts/VENDORED.md`
  name the new source.
- OSD 0.3.0 entries now use `https://openservicedirectory.org/ns#` as the
  canonical namespace for `@context.osd`. During migration, the retired
  `https://opensupport.directory/ns#` spelling is accepted for validation and
  treated as equivalent during brand verification. Search responses and parsed
  inputs are not rewritten; verification diffs use normalized values. This
  compatibility alias will be removed after registry results and brand
  manifests have migrated.
- Schema `$id`s moved from `https://osd.dev/schemas/` to
  `https://openservicedirectory.org/schemas/`.

### Added

- The 0.3.0 release `status.json`, from the same sync.

## 0.8.3

First public release. The package is now published on npm as `@osd-project/osd-cli` (earlier versions: `@zendesk/osd-cli`).

### Changed

- MCP sessions (`osd mcp`) allow 120 seconds to connect, up from 15. Hosts
  that ask a human to approve each outgoing request (Muse's "Allow once")
  could not finish the multi-request handshake in 15 seconds. After the
  handshake, `tools/list` and `tools/call` each get their own 120-second
  budget instead of sharing the connection deadline.
- A timeout or cancellation now aborts the in-flight request instead of
  leaving it running, and the message names the stage that stalled, e.g.
  `tools/call request timed out after 120000ms (stage: tools/call)`. These
  remain `unreachable` (exit 4).
- The OSD skill prefers native Poppy after verified discovery, but only on
  hosts that have a native Poppy connector. Hosts without one skip Poppy
  entirely: they never fetch or derive `poppy.json` and use the existing
  MCP path unchanged. If such a host gets only a Poppy listing, the skill
  reports that the brand supports Poppy and the host cannot use it. On a
  Poppy host, the skill uses a returned
  `application/poppy+json` listing or, failing that, derives
  `https://{brandDomain}/.well-known/poppy.json` from the verified
  listing's brand domain. The discovery URL and every redirect hop must
  be HTTPS; a non-HTTPS listing URL or hop is treated as malformed
  discovery and stops the flow without falling back to MCP. The native
  connector validates discovery
  redirects (HTTPS only, exact well-known path, `organization.domain`
  matching the final host) and the company identity. Direct MCP remains
  the fallback when Poppy is absent or the advertised version or channel
  is unsupported. Identity failures
  and malformed discovery stop with a report and never silently fall back
  to MCP. A write whose delivery is uncertain is never retried or resent
  on another channel.
- A request to contact support now authorizes the matching one-off
  connection, so the skill no longer asks again before using it.
  Discovery alone still never sends messages or creates a standing
  integration.

## 0.8.2

### Added

- `--allow-private-addresses` global flag: also connect to loopback,
  private, and link-local addresses, to test a local deployment. Same as
  `OSD_ALLOW_PRIVATE=1`; pass it before the subcommand
  (`osd --allow-private-addresses mcp ...`).

- Guarded fetches (server cards, brand catalogs, MCP, OAuth) honor
  `HTTPS_PROXY`/`https_proxy` (falling back to `HTTP_PROXY`/`http_proxy`)
  for HTTPS targets and respect `NO_PROXY`/`no_proxy`. TLS to the origin
  runs end-to-end through the CONNECT tunnel, so certificate verification
  is unchanged. Proxy configuration comes only from the process
  environment and is itself the authorization to use the proxy, private
  or reserved proxy addresses included; the proxy then handles
  destination enforcement while direct connections keep the CLI's address
  guard. Proxy credentials are sent as `Proxy-Authorization` and redacted
  from errors. Malformed or unsupported proxy URLs fail loudly instead of
  silently connecting directly.

### Changed

- Verification network failures now report the failing stage: `blocked by
  network policy` (guard refusal), `proxy connection failed` (CONNECT
  rejected or tunnel setup failed), `TLS connection failed` (certificate or
  handshake), or `connection failed` (DNS/refused/timeout), instead of an
  unadorned `fetch failed`. They remain `unreachable` -- a network failure
  is never reported as verified.

## 0.8.1

### Changed

- The OSD skill's discovery flow now runs `search --verify --json` by
  default and reuses the per-result endorsement verdicts it returns,
  instead of an unverified search followed by a separate verification
  step. Standalone `verify` is reserved for saved candidates without a
  current verdict or when a fresh check is needed. No CLI behavior
  changes.

## 0.8.0

### Added

- `osd mcp` prefers OAuth device authorization when the server advertises
  it, retaining browser-callback sign-in for other servers. Device sign-in
  prints a verification URL/user code, polls with pending/slow-down
  handling and expiry, then uses the existing credential store and MCP
  transport to connect. `--login` explicitly starts a fresh sign-in,
  including from non-interactive shells; normal cached and anonymous
  access stay silent.

## 0.7.2

### Security

- Store OAuth credentials in the OS vault when available, migrate legacy
  plaintext caches, and fail closed on unsafe fallback file permissions or
  Windows ACLs. Add `osd mcp logout [target]` for local deletion and best-effort
  token revocation for a specified target.
- Refuse private/reserved destinations by default. Reaching a trusted target
  on a private network requires the explicit `OSD_ALLOW_PRIVATE=1` (or
  `true`) opt-out.
- Refuse plaintext HTTP outside loopback, even with that opt-out.
- Bind brand-catalog connections to validated addresses without following redirects.
- `osd mcp` sign-in now decides the requested OAuth scopes itself instead of
  letting the MCP SDK silently ask for everything the server advertises.
  The CLI reads `scopes_supported` from the server's
  protected-resource / authorization-server metadata and requests exactly
  that list — `offline_access` included only when the authorization server
  advertises it, mirroring the SDK's own append rule so the wire never
  carries more than the log claims — and logs the
  requested scopes to stderr before the browser opens. A server advertising
  no `scopes_supported` gets no scope request.

### Changed

- **`osd mcp` gains an opt-in `--verify` flag** (verify-before-connect).
  With `--verify`, the target must be listed in the configured directory
  under its exact `url` (the registry-side exact-`url` filter) and that
  listing must verify against the brand domain's published manifest before
  the CLI resolves, connects, or hands an endpoint out via `--resolve-only`.
  Unlisted targets exit 5, ambiguous listings and inconclusive outcomes
  exit 1, unreachable directory or brand host exit 4, and a brand-manifest
  conflict exits 6. The only bypass is an explicit interactive
  confirmation; non-interactive runs always refuse. `osd mcp` also gains a
  `--target` option (or `OSD_REGISTRY_URL`) mirroring `osd search`. Without
  `--verify`, `osd mcp` connects exactly as before, with no directory
  lookup. The bundled agent skill now passes `--verify` on every `osd mcp`
  invocation. Until the registry deploys the exact `url` filter, `--verify`
  lookups fail closed: interactive users see the bypass prompt,
  non-interactive runs are refused.

### Fixed

- `osd search --verify` now maps the worst per-result verification verdict
  onto the exit code: no_match → 5, mismatch → 6, and the inconclusive
  verdicts (unreachable, invalid, malformed) → 1. Previously verdicts were
  annotations only and the exit code always reflected the search itself.

## 0.7.1

### Changed

- `osd verify` for contract `0.3.0` now fetches the brand's ARD manifest
  from `/.well-known/ard.json` instead of the `/api/mcp/ard.json` app
  route — the edge serves the well-known path now. Brands on old server
  builds without it verdict `unreachable` (exit 4).

## 0.7.0

### Changed

- **The private-address SSRF guard is temporarily opt-in.** Hosts
  on private networks (split-horizon DNS) resolve to private addresses, which
  made `osd mcp` refuse targets that users on those networks rely on. Refusals
  are now off by default and re-enabled process-wide with `OSD_ENFORCE_SSRF=1`.
  This is a deliberate, known regression of the SSRF posture — every
  outbound fetch (server cards, the MCP transport, OAuth discovery and
  token calls) previously refused private/reserved addresses — and the
  guard will return once private targets work without disabling it.
- When the guard IS enforced, a hostname resolving to a mix of public and
  private addresses now connects via the public subset instead of being
  refused outright, and refusal messages say why and name the
  `OSD_ENFORCE_SSRF` lever.
- Superseded in 0.7.2 (see Security above): private and reserved destinations
  are refused by default, `OSD_ALLOW_PRIVATE=1` is the opt-out, and
  `OSD_ENFORCE_SSRF` is removed.

### Fixed

- `osd search` and `osd verify` failed against the production directory with
  "target returned HTTP 200 with a body that is not a valid response". Loading
  the `undici` package (for the SSRF-guarded MCP fetch) installed undici's
  dispatcher as the global one, and Node's bundled `fetch` then returned raw
  brotli bytes for HTTP/2 + `content-encoding: br` responses (how a CDN
  serves the directory). Registry search and brand catalogs now use undici's
  own `fetch`, so every request in the CLI runs on a single undici copy.

## 0.6.0

### Added

- **The agent skill now ships inside the package.** `skill/` is
  generated at build time from `skill-src/osd/` with the package version
  stamped into every text file (`SKILL.md`, `references/*.md`), so skill
  text and CLI behaviour cannot diverge. A single
  command installs it, with no global install and no flags required:

  ```bash
  npx -y @zendesk/osd-cli@latest skill install
  ```

  - `skill install` copies the bundled skill to `<skills-dir>/osd/` and
    prints the path and version. Without `--dir` it resolves the directory
    by evidence: the one well-known skills directory that exists
    (`~/.claude/skills`, `~/.codex/skills`, `~/.cursor/skills`,
    `~/.config/opencode/skills`, `~/.pi/agent/skills`), else the neutral
    `~/.agents/skills`; several existing is an error, never a silent
    choice. `OSD_SKILL_DIR` overrides detection.
  - `skill install --print` writes the `SKILL.md` to stdout and touches
    nothing — the escape hatch for layouts the CLI does not know about.
  - `skill uninstall` removes only directories this package created
    (frontmatter `metadata.source: npm:@zendesk/osd-cli`); `skill status`
    exits 1 when the installed skill's version differs from the CLI's;
    `skill list` prints what the package bundles.
  - The skill conforms to the [Agent Skills format](https://agentskills.io/):
    `name` matching the directory, a bounded `description`, `compatibility`,
    and a `metadata` map — no invented top-level fields.
  - `skill install` makes zero network calls; everything ships in the
    package.
- `osd --help-json` prints the full command surface as stable JSON,
  generated from the live argument parser and validated in CI against a
  committed schema (`test/fixtures/help-json.schema.json`).

### Removed

- **BREAKING:** `osd install` and its per-client adapters (claude-code,
  codex, cursor, opencode, json) are removed. Use `osd mcp` to use a
  discovered service directly. The remaining commands are `search`,
  `verify`, `mcp` and `update`.

### Changed

- Moved to a new repository. No change to the published package.
- Removed internal ADR citations from CLI output, help text and docs: the `osd verify` disclosure note no longer carries an internal reference tag.

## 0.5.0

### Added

- `osd mcp <target>`: use a discovered MCP server directly, without
  installing it into a client. Lists the server's tools, or calls one with
  `--call <tool> --args '<json>'`; `--json` for scripting. Server-card URLs
  and endpoint URLs both work. Speaks MCP 2026-07-28 and falls back to the
  2025-era `initialize` handshake for older servers.
- OAuth sign-in for `osd mcp`: authorization code with PKCE and a loopback
  redirect. Tokens and client registration are cached per endpoint in
  `~/.osd/auth/` (`OSD_AUTH_DIR` overrides), 0600 in a 0700 directory, and
  tightened when read. `--no-auth` reports that sign-in is needed and stops;
  `--login` forces the browser flow from a non-interactive shell. The
  authorization URL must be `https` (or `http` on loopback) before a browser
  is opened.
- Exit codes for `osd mcp`: `0` ok, `2` bad input, `4` unreachable
  (retryable), `1` sign-in required or other failure, `64` usage.

### Changed

- Every outbound request (server cards, the MCP transport, OAuth discovery,
  registration and token calls) refuses private and reserved addresses. The
  check runs on the address each connection actually uses, so it covers
  every redirect hop and DNS rebinding. Requests that carry credentials or
  an MCP session only follow same-origin redirects. Address classification
  uses `ipaddr.js`, shared with brand-catalog verification.
- Requires Node.js 22.19.0 or later.

## 0.4.0

### Added

- **Self-update.** At most once a day, a detached background process checks
  the registry and installs a newer version with
  `npm install -g @zendesk/osd-cli@<version>`, using the user's `~/.npmrc`.
  A command never waits on it and stdout is never touched. The next run
  prints `osd: auto-updated <from> -> <to>` once on stderr.
  - Installs are serialized by a lockfile, staged next to the live copy,
    verified by running the staged `osd --version`, and swapped in with two
    renames, so commands running during an update never see a half-written
    install.
  - Deprecating the installed version (`npm deprecate`) moves it to
    `latest` on its next check, even backwards. This is the rollback path
    for a bad release.
  - If the install can't happen (`min-release-age`, a read-only prefix,
    offline), nothing changes, a notice is printed, and it retries on the
    next daily check.
  - Only global npm installs on Linux and macOS are updated.
  - `OSD_NO_AUTO_UPDATE=1` keeps the check and notice but never installs;
    `OSD_NO_UPDATE_CHECK=1` or `CI` disables everything. `OSD_UPDATE_TAG`
    follows another dist-tag.
- `osd update` upgrades to the newest published version immediately.
  `--check` only reports; `--json` prints the result as JSON. Exits `4` if
  the registry can't be queried.

### Changed

- `osd --version` reads the version from `package.json` instead of a
  hard-coded string.

## 0.3.1

### Fixed

- `osd search` and `osd verify` now default to contract version `0.3.0`.
  The production directory (`https://directory.zendesk.com`) no longer
  serves `0.1.0`, so plain `osd search` failed with
  `UNSUPPORTED_CONTRACT_VERSION` (exit 3). Pass `--contract-version 0.1.0`
  for registries that still serve it.

## 0.3.0

### Added

- `osd install` resolves an MCP server-card URL to its remote endpoint and
  registers it with Claude Code, OpenCode, Cursor, or Codex.
- Automatic client detection, idempotent installs, conflict reporting,
  `--force`, `--dry-run`, and a JSON config fallback for other clients.
- `osd install` launches the client-native authentication flow after
  registering (Claude Code and OpenCode); the human completes sign-in in
  the browser and the CLI never handles tokens. `--no-auth` skips it.

## 0.2.1

### Added

- `osd verify`: verify a single candidate catalog entry (stdin or
  `--candidate <file>`) against its brand domain's
  `/api/mcp/ai-catalog.json` with an exact structural match. (The
  endorsed `/.well-known/` path is deferred until it is available; the fetch
  target will move on a later bump.)
  Verdict exit codes: `0` verified, `4` unreachable (inconclusive),
  `5` no_match, `6` mismatch; `--json` prints a verdict object (including a
  `detail` field with the failure reason for `unreachable`).
- `osd search --verify`: annotate every result with a `verification`
  object; the exit code still reflects the search.
- The brand-catalog fetch is hardened against SSRF: RFC 1123 hostname
  validation, private/reserved IP blocklist after DNS, no redirect
  following, 1 MiB body cap, shared 8s deadline.

## 0.2.0

### Changed

- **Behavior change:** the built-in default target is now the production
  OSD directory (`https://directory.zendesk.com`) instead of
  the staging directory. Callers relying on the staging
  default must now pass `--target` or set `OSD_REGISTRY_URL` explicitly.

## 0.1.0

- Initial release: `osd search` against a configurable registry or
  resolver target, contract-versioned requests, federation modes, and
  structured exit codes.
