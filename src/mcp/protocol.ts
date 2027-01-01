/**
 * Model Context Protocol (MCP) constants shared by the MCP endpoints.
 *
 * FxEmbed exposes its JSON API over the MCP Streamable HTTP transport: a single endpoint
 * (e.g. `https://api.fxtwitter.com/mcp`) accepts JSON-RPC 2.0 messages via POST and answers
 * with JSON (no SSE stream, no sessions).
 */

export const MCP_JSONRPC_VERSION = '2.0' as const;

/** MCP protocol revisions this server can negotiate, newest first. */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
] as const;

export type McpProtocolVersion = (typeof MCP_SUPPORTED_PROTOCOL_VERSIONS)[number];

export const MCP_LATEST_PROTOCOL_VERSION: McpProtocolVersion = MCP_SUPPORTED_PROTOCOL_VERSIONS[0];

/** Request header a client uses to tell the server which protocol revision it is speaking. */
export const MCP_PROTOCOL_VERSION_HEADER = 'mcp-protocol-version';

/** JSON-RPC 2.0 error codes (plus the MCP-relevant subset). */
export const JSON_RPC_ERROR = {
  /** Invalid JSON was received by the server. */
  PARSE_ERROR: -32700,
  /** The JSON sent is not a valid JSON-RPC Request object. */
  INVALID_REQUEST: -32600,
  /** The method does not exist / is not available. */
  METHOD_NOT_FOUND: -32601,
  /** Invalid method parameters (including unknown tools and invalid tool arguments). */
  INVALID_PARAMS: -32602,
  /** Internal JSON-RPC error. */
  INTERNAL_ERROR: -32603
} as const;
