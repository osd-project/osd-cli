# Connecting a discovered MCP server

Reference for Part 4 of the `osd` skill. After the human chooses a
standing connection, the CLI resolves the endpoint; the human's client
does the registration through its own MCP configuration. The agent never
edits client config files and never handles credentials.

## Resolve the endpoint

```bash
npx -y @osd-project/osd-cli@{{version}} mcp "<result-url>" --verify --resolve-only --json
```

`--verify` checks the target against the directory and the brand's own
manifest first; the endpoint is printed only if verification passes.
`--resolve-only` only resolves: no connection, no OAuth — those belong to
the human's client at first use. The server card resolves to its
streamable-http endpoint. Clients want
that endpoint URL in their MCP config, not the card URL — a client handed
the card URL fails. Always resolve through the command; never fetch the
card yourself.

## Registration notes, per client

The client owns its own config; these notes are for the human:

| Client | Where the endpoint goes |
| --- | --- |
| Claude Code | The client's own MCP management command (e.g. `claude mcp add`). |
| OpenCode | The client's MCP config. |
| Cursor | `mcp.json`. |
| Codex | `config.toml`. |
| Other | An `mcpServers` entry pointing at the endpoint URL. |

Most clients walk the OAuth chain natively on first use: 401 ->
protected-resource metadata -> authorization server -> browser login.
After registration the human restarts the client; MCP servers load at
startup.

## Rules for the agent

- Resolve the endpoint through the CLI only; never fetch the card.
- Hand the endpoint to the human; never edit a client config yourself.
- If the client has no remote-MCP support, stop and offer direct use
  (Part 4b of the skill).
- Never invoke the endpoint as a substitute for the human connecting it,
  outside the skill's direct-use path.
- Never handle OAuth credentials or tokens.
