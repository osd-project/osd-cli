/**
 * Minimal MCP server-card handling: just enough to tell "this JSON document
 * is a server card" apart from "this is an endpoint URL", and to pull the
 * connection endpoint out of a card.
 *
 * The full card schema lives at https://static.modelcontextprotocol.io —
 * this CLI deliberately does not validate against it. Registration needs
 * only the streamable-http remote; strict validation would reject cards
 * from servers whose schema drafts differ slightly from ours.
 */
export interface McpServerCard {
  name?: string;
  displayName?: string;
  remotes?: Array<{ type?: string; url?: string }>;
}

/** True when the document looks like an MCP server card. */
export function isServerCard(doc: unknown): doc is McpServerCard {
  return (
    typeof doc === "object" &&
    doc !== null &&
    Array.isArray((doc as McpServerCard).remotes)
  );
}

/** First streamable-http remote URL in the card, if any. */
export function cardEndpoint(card: McpServerCard): string | null {
  const remote = (card.remotes ?? []).find(
    (r) =>
      r !== null &&
      typeof r === "object" &&
      r.type === "streamable-http" &&
      typeof r.url === "string" &&
      r.url.length > 0,
  );
  return remote?.url ?? null;
}

export function remoteCount(card: McpServerCard): number {
  return card.remotes?.length ?? 0;
}
