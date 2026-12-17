# OSD CLI

A command-line client for OSD discovery. It searches registries and resolvers,
verifies candidates against the brand's domain, and uses discovered MCP
endpoints directly.

The package is distributed through the public npm registry. It does
not yet have a public bootstrap installer, prebuilt binary, or code signing.

## Install

The package is published to the public npm registry as
`@osd-project/osd-cli`. Install it globally:

```bash
npm install -g @osd-project/osd-cli
osd search "<query>" --target <url>
```

> **Just-released versions:** if your `~/.npmrc` sets `min-release-age`
> (npm's supply-chain guard that refuses versions published in the last N
> days), a fresh release will fail to install until it ages past that
> window. To install a version newer than your window deliberately:
>
> ```bash
> npm install -g @osd-project/osd-cli --min-release-age=0
> ```

## Agent skill

The CLI ships its agent skill in the same package, so a single npx
command installs it — no global install, no checkout, nothing else to
configure:

```bash
npx -y @osd-project/osd-cli@latest skill install
```

`skill install` copies the bundled skill to `<skills-dir>/osd/` and prints the
absolute path and version. With no `--dir` it resolves the directory itself:

- the one well-known skills directory that already exists on the machine
  (`~/.claude/skills`, `~/.codex/skills`, `~/.cursor/skills`,
  `~/.config/opencode/skills`, `~/.pi/agent/skills`) — the CLI holds no
  per-harness table beyond that evidence-gated list;
- `~/.agents/skills` on a machine with none of them (fresh machines,
  personal agents);
- an error listing the candidates when several exist — never a silent
  choice.

`OSD_SKILL_DIR` overrides detection (the env var is the whole mechanism,
like `OSD_REGISTRY_URL`). Every command in the installed `SKILL.md` invokes
the CLI through a version pin stamped at build time
(`npx -y @osd-project/osd-cli@<version> ...`), so the skill's instructions and
the CLI's behaviour cannot diverge. Uninstall removes only what this
package wrote (`metadata.source` ownership marker); `skill status` exits 1
when the installed skill is out of date; `skill install --print` writes the
`SKILL.md` to stdout for any layout the CLI does not know about.

To work on the CLI itself, build it from a checkout instead:

```bash
# From the repository root
pnpm install
pnpm build
```

That builds `dist/index.js`. Run it directly with Node:

```bash
node dist/index.js search "<query>" --target <url>
```

Or make the `osd` command available on your `PATH` for the current shell
session:

```bash
pnpm link --global
osd search "<query>" --target <url>
```

`pnpm link --global` symlinks this package into your global
`pnpm` bin directory, so `osd` keeps running the workspace's built output. To
remove it later, run `pnpm uninstall --global @osd-project/osd-cli`.

A Skill that wants to install the CLI automatically (rather than assuming a
contributor already ran the steps above) can shell out to:

```bash
pnpm --dir <path-to-osd-cli> install
pnpm --dir <path-to-osd-cli> build
pnpm --dir <path-to-osd-cli> link --global
```

Prefer the published install (`npm install -g @osd-project/osd-cli`) when you
just want the CLI; the from-source path is for developing it. A
checksum-verified install script would replace both for external
distribution.

## Usage

```bash
osd search "<query>" --target <url> [options]
osd verify [--candidate <file>] [options]
osd mcp "<server-card-or-endpoint-url>" [--call <tool> [--args <json>]] [options]
osd update [--check] [--json]
```

### Search options

| Option | Description | Default |
| --- | --- | --- |
| `-t, --target <url>` | Query only this registry or resolver. Can also be set via `OSD_REGISTRY_URL`. | every `active` registry in `https://openservicedirectory.org/.well-known/osd-registries.json`, queried in parallel and combined round-robin |
| `--json` | Print the registry response for `--target`, or the `osd-cli-federation` 0.1.0 response for directory search. | `false` |
| `--contract-version <version>` | Exact OSD contract version to request (sent as `OSD-Accept-Contract-Version`). Pass `0.1.0` for registries that still serve it. | `0.3.0` |
| `--federation <mode>` | `auto`, `referrals`, or `none` for a selected registry. Directory search always uses `none`. | `auto` with `--target`; `none` otherwise |
| `--page-size <n>` | Maximum number of results to return (1–100 for directory search). | 20 for directory search; registry default with `--target` |
| `--page-token <token>` | Opaque continuation token. Directory tokens expire after one hour and are bound to the query and directory revision. | — |
| `--allow-local-registry` | Allow an explicitly selected HTTP or HTTPS loopback registry. | `false` |
| `--verify` | Verify every result against its brand domain's published catalog and annotate each with a `verification` object. Explicit targets retain verdict exit codes; directory search preserves search status and uses `not_checked` for unfinished checks. | `false` |
| `--filter <key=value>` | Structured filter, repeatable. Repeated keys become an array. | — |

### Examples

Search a locally running registry:

```bash
osd search "airline baggage support" --target http://localhost:4000 --allow-local-registry
```

Same query, machine-readable output for scripting or CI:

```bash
osd search "airline baggage support" --target http://localhost:4000 --allow-local-registry --json
```

Filter by brand domain (the OSD `0.3.0` brand term):

```bash
osd search "invoice help" \
  --target http://localhost:4000 \
  --allow-local-registry \
  --filter "osd:brandDomain=brand.example.com"
```

Point at a target without repeating `--target` on every call:

```bash
export OSD_REGISTRY_URL=http://localhost:4000
osd search "invoice help" --allow-local-registry
```

Run against every well-known OSD directory with no flags. Results are combined
round-robin, preserving each registry's ordering; identical entries are merged
and conflicting entries are reported. A directory that fails, takes longer than
10 seconds, or returns an invalid response is skipped with a warning. Directory
JSON includes coverage, warnings, conflicts, updates, and an optional continuation
token:

```bash
osd search "northstar devices"
```

The well-known list URL can be overridden for testing with
`OSD_WELL_KNOWN_URL`. The list and its endpoints must be valid HTTPS directory
records. Entries pointing at private or loopback addresses are skipped unless
private addresses are allowed, so a local list also needs `OSD_ALLOW_PRIVATE=1`;
a throwaway TLS certificate can be trusted with `NODE_EXTRA_CA_CERTS`.

List the tools a verified candidate's server offers:

```bash
osd mcp "https://support.example.com/server-card.json"
```

Call a tool directly:

```bash
osd mcp "https://support.example.com/server-card.json" \
  --call get_rebooking_options --args '{"destination":"Singapore"}'
```

MCP options:

| Option | Description |
| --- | --- |
| `-t, --target <url>` | Base URL of the OSD directory the target is verified against with `--verify`. Can also be set via `OSD_REGISTRY_URL`. Defaults to any `active` well-known directory vouching for the target. |
| `--verify` | Verify the target against the directory and the brand's own manifest before connecting; connect only if verification passes, or if you explicitly confirm in an interactive run. |
| `--call <tool>` | Call the named tool instead of listing the server's tools. |
| `--args <json>` | Tool arguments as a JSON object (only meaningful with `--call`). |
| `--json` | Print the result as a JSON object for scripting. |
| `--no-auth` | Never start a sign-in flow; report auth-required and stop. Cached credentials are still used. |
| `--login` | Start a fresh sign-in, preferring device authorization when the server advertises it. Also works from a non-interactive shell and when credentials are cached or the server permits anonymous access. |

With `--verify`, `osd mcp` verifies the target before connecting
(verify-before-connect): the target must be listed in the directory under
its exact URL and that listing must match the brand domain's own published
manifest. Unlisted, ambiguous, or unverifiable targets are refused; an
interactive run can override the refusal with an explicit confirmation, a
non-interactive run never can. The gate covers every connection path,
including `--resolve-only`. Without `--verify`, `osd mcp` connects as
before, with no directory lookup.

`osd mcp` resolves the card at call time and writes no client
configuration. If the server requires authorization, an interactive run
prefers OAuth device authorization when advertised and caches credentials
for later runs. Servers without device-flow support use the existing
browser-callback authorization-code/PKCE flow.
The requested OAuth scopes come from the server's own
`scopes_supported` advertisement and are printed to stderr before the
sign-in starts. A non-interactive shell does not start human interaction
automatically; use `--login` once to sign in and warm the cache.

To explicitly start a fresh sign-in, including for an assistant or CLI
that cannot receive a browser callback:

```bash
osd mcp "https://support.example.com/api/mcp" --login --json
```

For servers advertising device authorization, the CLI prints the
verification URL and user code to stderr. Open that URL
in your own browser, sign in, and approve the request you started. Keep the
command running: it polls the discovered token endpoint at the server's
interval, backs off on `slow_down`, and stops on denial or expiry. After
approval it caches the tokens using the existing credential store, connects
to MCP, and lists tools (or runs the requested `--call`). The private device
code and issued tokens are never printed. JSON results stay on stdout.

`--login` deliberately starts a new sign-in even when a token is
cached. Later runs without it reuse cached credentials. It cannot be
combined with `--no-auth` or `--resolve-only`. The CLI chooses the flow from
the server's advertised capabilities; there is no device-specific option.
Device authorization must also be permitted by the registration response.
Once a device flow is selected, denial, expiry or server errors are
reported without silently switching to browser login.
A failed device sign-in preserves the previously cached client/token pair.

### Testing device authorization

For development or staging, run the built checkout directly. From the
repository root:

```bash
pnpm install --frozen-lockfile
pnpm build
```

Use an environment where the MCP integration and authorization server's
device-flow implementation are enabled, with a test user who can sign in.
Discovery must advertise `device_authorization_endpoint` and the device
grant, and registration must permit that grant for a public OAuth client.
The returned client ID must be accepted by both device initiation and the
MCP token endpoint. Device registration requires no browser callback;
refresh-token support is requested only when the server advertises it.

Set the endpoint to the chosen test account's normal HTTPS hostname. The
example below is a placeholder; replace it with your staging/test endpoint:

```bash
export MCP_ENDPOINT="https://support.example.com/api/mcp"
node dist/index.js mcp "$MCP_ENDPOINT" --login --json
```

Keep the command running. Open its printed verification URL in a private
browser session, sign in as the test end user, check the displayed request
and approve. The CLI should complete sign-in and print JSON containing the
MCP server information and available tools. That verifies the token works
with MCP, rather than only verifying token issuance. The private device
code and issued tokens stay inside the client.

Next, check that the cached credential works without another sign-in:

```bash
node dist/index.js mcp "$MCP_ENDPOINT" --no-auth --json
```

Repeat with `--login` when you want a fresh authorization, including
denial and expiry cases. For a multi-brand account, test the default tenant
hostname and a supported additional-brand hostname separately, following
each returned verification URL through sign-in and approval. A tunnel that
forwards only to MCP is a different routing setup from the normal tenant
hostname and needs its own endpoint-reachability check.

Useful failure signals:

- **Device authorization not advertised:** check the deployed server build
  and account enablement. The CLI does not guess the device endpoint.
- **Registration did not allow the device grant:** align the registration
  response with discovery before testing initiation and polling.
- **Device initiation returns 404/4xx:** check the returned endpoint's
  routing, account flag and public client configuration.
- **Token request rejected:** verify the same client ID is accepted at both
  endpoints, and expected pending/slow-down responses pass through the MCP
  token proxy.
- **MCP returns 403 after sign-in:** check access to the selected resource
  or brand. A valid OAuth token does not enable a disabled MCP entry point.
- **Sign-in lands on the wrong page:** check the verification URL's hostname
  and the brand/default-tenant login return path.

For a trusted private-network test host refused by the address guard, use
the existing `--allow-private-addresses` flag (or `OSD_ALLOW_PRIVATE=1`)
opt-in. Keep TLS verification enabled.
`OSD_AUTH_DIR` relocates cache files/markers; the OS vault still keys its
credentials by endpoint, so a different directory does not isolate vault
entries. Avoid sharing or committing tokens, passwords or cache contents.

Credentials use the OS vault when available: macOS Keychain (`security`),
Linux Secret Service (`secret-tool`), or Windows Credential Locker
(`PasswordVault` via PowerShell). Only a marker is written under
`~/.osd/auth/<endpoint-hash>.json`; existing plaintext caches migrate into
the vault on read. If the vault tool is unavailable, the fallback is a
**plaintext** JSON file restricted to this user (directory `0700`, file
`0600`, or checked Windows ACLs). Unsafe caches are not read, and writes
fail if these restrictions cannot be enforced. `OSD_AUTH_DIR` relocates
this directory; it must be a directory this user can restrict to `0700`,
not a shared directory such as `/tmp`.

Neither option stops a malicious process running as the same OS user:
an unlocked keychain or Windows user-protected vault can still be accessed
by that user. The plaintext fallback only protects against other users.
On macOS, the `security -w` argument briefly exposes the credential in the process list.
If the auth directory cannot be made private, a vault save still succeeds
without a marker; use logout with a target to remove that vault entry.

Run `osd mcp logout <server-card-or-endpoint-url>` to delete that target's
cached credentials and attempt server-side revocation of its refresh and
access tokens. Revocation is best-effort; network or discovery failures
print a warning but do not prevent local deletion. `osd mcp logout` without a
target deletes all local cache entries without attempting revocation.
If the host is down, the cache is removed for the URL you typed. A server-card
URL that cannot be fetched or answers HTTP 401 or 403 will not match the stored endpoint, so run
`osd mcp logout` with no argument to clear every local entry.

Private and reserved targets are refused by default for server cards,
brand catalogs, MCP, and OAuth. Use a public HTTPS endpoint. For trusted
targets on a private network only, pass `--allow-private-addresses` (or set
`OSD_ALLOW_PRIVATE=1`/`true`). Plain HTTP is allowed only on loopback, even with that opt-out;
loopback MCP/OAuth stubs also need the opt-out.

### Proxies

Guarded fetches (server cards, brand catalogs, MCP, OAuth) honor
`HTTPS_PROXY`/`https_proxy` for HTTPS targets, falling back to
`HTTP_PROXY`/`http_proxy`, and respect `NO_PROXY`/`no_proxy` (comma- or
whitespace-separated host or domain-suffix entries, optional `:port`, a
bare `*` matches everything). Only `http:`/`https:` proxy URLs are
supported; a malformed or unsupported proxy URL fails the request loudly
rather than silently connecting directly. To use an authenticated proxy,
put the username and password in the proxy URL itself, as the userinfo part
(`username:password@`) between the `http://` or `https://` scheme and the
host. Percent-encode any reserved character in either value (for example `@`
as `%40`); a username cannot contain a colon, because Basic authentication
splits at the first one. The CLI sends them as a `Proxy-Authorization` Basic
header and they never appear in errors or diagnostics.

No OSD-specific configuration is needed: proxy settings come only from the
process environment, and a configured proxy is treated as authorization to
use it -- wherever it resolves, private or reserved addresses included (a
loopback sidecar, or a hosted assistant's egress proxy).

**Security boundary:** when a proxy applies, the origin's address is never
resolved locally -- the CLI issues `CONNECT <origin>:443` to the proxy and
runs TLS to the origin end-to-end through the tunnel, so certificate
verification is unchanged and destination network restrictions are
enforced by the proxy, not the CLI. Direct connections -- every request
when no proxy is configured, and every `NO_PROXY` request -- keep the
CLI's address guard: private and reserved destinations stay blocked, and
`--allow-private-addresses` remains the opt-out for trusted private-network
targets.

Verification failures say which stage failed: `blocked by network policy`
(guard refusal), `proxy connection failed` (CONNECT rejected or tunnel
setup failed), `TLS connection failed` (certificate or handshake), or
`connection failed` (DNS/refused/timeout). All remain `unreachable` -- a
network failure is never reported as verified.

Human-readable search output against a running registry:

```text
$ osd search "device repair"
1 result(s):

  Acme Devices Repair Support (urn:air:acme-electronics.example:electronics:repair)
    score:        28
    source:       http://localhost:4000/search
    url:          https://support.acme-electronics.example/electronics/repair.json
    capabilities: osd.ask
```

Verify every result against its brand domain while searching:

```bash
osd search "shoe repair" --verify
```

Re-verify one saved candidate (a single catalog entry, not the whole search
response):

```bash
osd search "shoe repair" --json | jq '.results[0].entry' | osd verify
osd verify --candidate candidate.json --json
```

## `osd verify`

```bash
osd verify [--candidate <file>] [--json] [--contract-version <version>]
```

Reads a single candidate catalog entry from stdin or `--candidate <file>`
(exactly one of the two), fetches the brand-domain catalog from the
brand's own domain, and applies an exact structural match: every
field of the entry must agree, with resolver annotations (`score`, `source`,
`provenance`, `warnings`, `conflicts`, `verification`) excluded.

A verdict means the bytes agree (or not) with what the brand's domain
publishes. It is a structural match only -- no cryptographic validation of
`trustManifest` is performed in v1.

The fetch is hardened because `brandDomain` is registry-controlled input:
strict RFC 1123 hostname validation, a private/reserved IP blocklist after
DNS resolution, https-only, no redirects followed, a ~1 MiB body cap, and an
~8s total budget.

### Verify exit codes

| Code | Verdict | Meaning |
| --- | --- | --- |
| `0` | verified | The candidate structurally matches an entry in the brand's catalog. |
| `1` | malformed catalog | The brand's catalog could not be parsed or failed validation. Treat the candidate as unverified. |
| `2` | invalid candidate | The candidate input itself is bad (not JSON, schema-invalid, bad brandDomain). Not a verdict. |
| `4` | unreachable | Inconclusive and retryable: DNS failure, timeout, 404, non-2xx, redirect, over-size or non-JSON body. Expected while a brand has not published its catalog yet. |
| `5` | no_match | Definitive: no catalog entry shares the candidate's identifier. The brand does not endorse this candidate. |
| `6` | mismatch | Definitive conflict: the brand's entry for this identifier differs structurally. The diff lists the differing fields; a mismatch can be an unpropagated update, not necessarily fraud. |
| `64` | usage | Bad command-line input (e.g. both stdin and `--candidate`, or neither). |

With `--json`, the verdict kinds print a verdict object on stdout:
`{verdict, brandDomain, catalogUrl, detail, diff[]}`. `detail` carries the
failure reason for `unreachable` (DNS failure, HTTP status, redirect, etc.)
and is `null` for the other verdicts.

## Behavior

- With `--target`, the CLI sends `POST <target>/search` with a JSON body
  conformant to `contracts/schemas/registry-search-request`. Without a target,
  it loads the well-known directory list and posts to each active entry's
  complete `searchEndpoint`, without appending `/search`.
- It never chooses a candidate on the caller's behalf. Explicit-target results
  retain the target's order; directory results are merged round-robin and
  include source registries, conflicts, and coverage information.
- An explicit-target JSON response is validated against the pinned
  `contracts/schemas/registry-search-response` schema before being printed;
  a mismatch is reported as a warning on stderr and exits nonzero. During
  directory fan-out, an invalid or incompatible directory is skipped and
  reported in `warnings`/`coverage` while other directories can still succeed.
- An error response is validated against `contracts/schemas/error-response`
  and printed as `Error: <errorCode> (HTTP <status>): <message>` -- no stack
  trace, no raw JSON dump (unless `--json` is set, in which case the raw
  error body is printed to stdout).
- With `--verify`, every result is checked against its brand domain's
  published catalog (exact structural match) and annotated with a
  `verification` object (`verified`, `mismatch`, `no_match`, `unreachable`,
  `invalid`, `malformed`). For an explicit `--target`, the exit code reflects
  the worst verdict on the page: `mismatch` exits `6`, `no_match` exits `5`,
  and the inconclusive verdicts (`unreachable`, `invalid`, `malformed`) exit
  `1`. Directory search instead preserves the search exit status and annotates
  candidates with `verified`, another verdict, or `not_checked`. Results are
  always printed, whatever the exit code.

## Updates

`osd` keeps itself up to date. At most once a day, a background process
checks the registry and, if a newer version is published, installs it. The
next command tells you once, on stderr:

```
osd: auto-updated 0.4.0 -> 0.4.1 (set OSD_NO_AUTO_UPDATE=1 to opt out).
```

- The check and the install run in a detached process using your own
  `~/.npmrc` (`npm view`, then `npm install -g @osd-project/osd-cli@<version>`).
  A command never waits on them, and stdout (including `--json`) is never
  touched.
- Installs are pinned to the exact version that was checked and serialized
  by a lockfile, so parallel runs don't collide.
- The new version is installed into a staging directory next to the live
  copy, checked there (its `osd --version` must run and report that
  version), and only then swapped in with two renames. The live copy is
  never half-written: a command that starts mid-update still runs, and an
  update that is killed partway leaves the old version working. A failed
  check just discards the staged copy.
- **Rollback:** if the installed version is deprecated (`npm deprecate`), it
  moves to `latest` on its next check, even if that is an older version.
  To pull a bad release, deprecate it and move `latest` back.
- If the install can't happen (npm refuses a version younger than your
  `min-release-age`, the global prefix isn't writable, or you are offline),
  nothing changes and it retries on the next daily check. Meanwhile each
  command prints:

  ```
  osd: update available 0.4.0 -> 0.4.1. Run `osd update` to upgrade now (set OSD_NO_UPDATE_CHECK=1 to silence).
  ```

- `osd update` installs the newest version immediately and shows npm's
  output. `osd update --check` only reports. Both accept `--json`.
- Only global npm installs on Linux and macOS are checked and updated;
  anything else gets no notice and no update:

  | How osd was installed | Notice | Updates itself |
  | --- | --- | --- |
  | `npm install -g @osd-project/osd-cli` | Yes | Yes |
  | `npm install -g ./osd-project-osd-cli-<v>.tgz` (from `npm pack`) | Yes | Yes, if the machine can reach the npm registry |
  | `npm install -g ./folder` or `pnpm link` (symlink to a checkout) | No | No |
  | A project's local `node_modules` | No | No |
  | Unpacked zip, or `node dist/index.js` | No | No |
  | Any platform other than Linux or macOS (e.g. Windows) | No | No |
  | No npm registry access | No (the check fails and records the error) | No |

  To share a build, send the `npm pack` tarball, not a zip or a folder.

| Variable | Effect |
| --- | --- |
| `OSD_NO_AUTO_UPDATE=1` | Check and print the notice, but never install in the background. |
| `OSD_NO_UPDATE_CHECK=1` or `CI` | No check, no notice, no install. |
| `OSD_UPDATE_TAG=<tag>` | Follow a dist-tag other than `latest` (for testing prereleases). |
| `OSD_NPM=<path>` | The npm to use (default: the one next to the running `node`). |

State lives in `$XDG_CONFIG_HOME/osd/` (default `~/.config/osd/`):
`update-check.json` records the last check and any error, and `update.lock`
exists only while an install is running.

## Exit codes

Codes `0`, `1`, `2`, `4` and `64` are shared with `osd verify` (verify never
exits `3`: an unsupported local contract version is a usage error, `64`),
which adds verdict codes `5` and `6` (see the verify table above for the full
verdict semantics). With explicit-target `osd search --verify`, the worst
per-result verdict maps onto these same codes (`mismatch` → `6`, `no_match` →
`5`, inconclusive verdicts → `1`); the annotated results are still printed.
Directory `osd search --verify` keeps the search status and uses per-candidate
verdicts, including `not_checked` when the verification deadline expires.

| Code | Meaning |
| --- | --- |
| `0` | Success (including zero search results). For `osd verify`: verdict `verified`. |
| `1` | The target returned an unmapped or invalid response, contract validation failed, or an MCP server did not speak MCP correctly or (with `--no-auth`) required authorization. For `osd verify`: the fetched brand catalog was malformed. Also used when the CLI installation is broken. |
| `2` | The target rejected the request as invalid (`INVALID_ARGUMENT`, HTTP 400). For `osd verify`: the candidate input was invalid. |
| `3` | The target does not support the requested contract version (`UNSUPPORTED_CONTRACT_VERSION`, HTTP 406). |
| `4` | The CLI could not reach the target at all (DNS, connection refused, timeout, etc.). For `osd verify`: verdict `unreachable` -- inconclusive, safe to retry. For `osd update`: the npm registry could not be queried. |
| `5` | `osd verify` verdict `no_match`: no catalog entry shares the candidate's identifier. For explicit-target `osd search --verify`: the worst verdict on the page was `no_match`. |
| `6` | `osd verify` verdict `mismatch`: the brand's entry for this identifier differs structurally. For explicit-target `osd search --verify`: the worst verdict on the page was `mismatch`. |
| `64` | The command-line arguments themselves were invalid. |

## Development

```bash
pnpm build       # compile TypeScript to dist/
pnpm typecheck   # type-check without emitting
pnpm test        # run unit tests
pnpm e2e         # pack + install the CLI, run it against a local OSD stack (see e2e/README.md)
```

Tests validate CLI behavior against the repository's own pinned contract
schemas and fixtures under `contracts/`, so they only pass when this
package's request/response handling stays conformant with the current
contract set.

## Known limitations

- Targets on a private network require the explicit
  `--allow-private-addresses` flag (or `OSD_ALLOW_PRIVATE=1`) opt-out. Without it, mixed public/private HTTPS DNS answers connect via
  the public subset. HTTP names must resolve only to loopback. Registry search
  rejects non-loopback HTTP targets but does not enforce private-address checks
  or a response-size cap.
- Only direct registry mode has been exercised end to end. Resolver-mode
  behaviors (exact contract-version negotiation across multiple
  registries, combined provenance) are not yet covered by dedicated tests.
- Verification fetches `https://{osd:brandDomain}/.well-known/ard.json`
  for contract `0.3.0`, and the app route `/api/mcp/ai-catalog.json` for
  contract `0.1.0` (its `/.well-known/` route is not available on every
  server yet). Brands on old server builds without the well-known route
  verdict `unreachable` (exit 4 from `osd verify`).
- Verification is a structural match only: `trustManifest` is compared as
  data when present, but no did:web resolution or signature validation is
  performed.
- There is no install script, no checksums manifest, no prebuilt binaries,
  and no code signing. Distribution and packaging remain open decisions.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Copyright and license

Copyright 2026 Zendesk, Inc.

Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with the License.
You may obtain a copy of the License at

http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License.
