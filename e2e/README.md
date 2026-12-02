# End-to-end suite

Runs the **released CLI** as a child process against a local OSD stack that
uses real protocols, following the path a personal assistant takes: search a
brand, take the listing URL, connect, call a tool, sign in.

```sh
pnpm e2e                          # npm pack + install, then run the suite (~10s)
E2E_CLI=dist/index.js pnpm e2e    # inner loop: test the current build (run `pnpm build` first)
E2E_CLI=osd pnpm e2e              # test an installed release on PATH
```

No Docker, no network, no secrets: everything binds to `127.0.0.1` on
ephemeral ports, and a throwaway TLS certificate is generated per run.

## What runs

| Piece | Where | What it is |
| --- | --- | --- |
| CLI under test | `global-setup.ts` | `npm pack` → `npm install` into a scratch prefix, so packaging slips (missing `files`, misplaced dependencies) and bugs that only exist in the built output fail here |
| Registry | `harness/registry.ts` | OSD contract 0.3.0 `POST /search`, served like production: HTTP/2 + TLS + brotli |
| Brand host | `harness/brand-host.ts` | HTTPS origin with MCP server cards and MCP servers from the official SDK (`@modelcontextprotocol/server`) |
| OAuth server | `harness/oauth-server.ts` | OAuth authorization server (dynamic client registration, PKCE S256, device authorization, refresh tokens); unit-tested in `oauth-server.test.ts` |
| Runner | `harness/cli.ts` | Spawns `osd` with a hermetic env; plays the browser for `--login` by following the authorization redirect into the CLI's loopback callback |
| Fixtures | `harness/fixtures.ts` | Shared data: which brands exist, how the registry lists them |

The CLI trusts the stack's certificate through `NODE_EXTRA_CA_CERTS`, so the
shipped binary needs no test-only switches: TLS verification stays on, the
browser launcher is replaced by no-op `open`/`xdg-open` on `PATH`, and
`OSD_NO_UPDATE_CHECK=1` keeps the CLI from self-updating.

## Coverage (`mcp.e2e.ts`)

- `osd --version` matches `package.json`
- `osd search` (human and `--json`) over HTTP/2 + brotli; unreachable registry → exit 4
- search → `osd mcp <listing url> --json` lists the server's tools
- `--resolve-only`, endpoint URL vs card URL, `--call` with `--args`, unknown tool
- OAuth: `--no-auth` reports auth-required; servers without device support use browser-callback sign-in, reuse cached tokens and honour a fresh `--login`
- Device OAuth: advertised device support is preferred automatically; `--login` registers, initiates, polls pending, receives browser approval, connects to MCP, and caches/reuses the token without a loopback callback
- Non-interactive calls without cached tokens require `--login` and do not implicitly register or start device authorization
- The default policy refuses a loopback target before connecting (no opt-out set)

## Limits

- **`osd verify` is not covered.** It fetches `https://<brandDomain>/...` on
  port 443 and requires a DNS hostname, so it cannot reach this ephemeral-port
  loopback stack. Unit tests cover it; it needs a containerized stack.
- **The stack lives on loopback.** MCP/OAuth stub cases explicitly set
  `OSD_ALLOW_PRIVATE=1`; the default-policy refusal case leaves it unset.
- **Device approval is simulated.** The fixture records approval when the
  test browser visits the verification URL. It exercises polling, tokens
  and real MCP initialization, while actual login/consent and brand-host
  redirects need verification against the target authorization server.

## Adding a protocol or scenario

Bring up the server in `harness/` (a fetch-shaped handler is easiest; see
`toWebRequest` / `sendWebResponse` in `harness/http.ts`), add a listing with
the matching `type` in `harness/fixtures.ts`, and add a `<protocol>.e2e.ts`
file.
