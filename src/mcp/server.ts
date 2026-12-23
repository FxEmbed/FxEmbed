/**
 * Minimal MCP server (Streamable HTTP transport, JSON responses, stateless).
 *
 * Handles the JSON-RPC 2.0 messages an MCP client sends to a single endpoint:
 *   - `initialize` (+ `notifications/initialized`)
 *   - `ping`
 *   - `tools/list`
 *   - `tools/call`
 *
 * The tools call back into the in-process FxEmbed API through `options.dispatch`, so MCP
 * responses are produced by exactly the same handlers as the REST API.
 */

import type { McpTool } from './tools';
import { buildQueryString } from './tools';
import {
  JSON_RPC_ERROR,
  MCP_JSONRPC_VERSION,
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION_HEADER,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  type McpProtocolVersion
} from './protocol';

export type McpDispatcher = (pathWithQuery: string) => Promise<Response>;

export interface McpServerInfo {
  name: string;
  title?: string;
  version: string;
}

export interface McpServerOptions {
  serverInfo: McpServerInfo;
  /** Optional usage notes sent to the client in the `initialize` result. */
  instructions?: string;
  tools: McpTool[];
  dispatch: McpDispatcher;
}

type JsonRpcId = string | number | null;

interface JsonRpcSuccessResponse {
  jsonrpc: typeof MCP_JSONRPC_VERSION;
  id: JsonRpcId;
  result: unknown;
}

interface JsonRpcErrorResponse {
  jsonrpc: typeof MCP_JSONRPC_VERSION;
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
}

type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

interface CallToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

class McpRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown
  ) {
    super(message);
    this.name = 'McpRpcError';
  }
}

const SUPPORTED_PROTOCOL_VERSION_SET: ReadonlySet<string> = new Set(
  MCP_SUPPORTED_PROTOCOL_VERSIONS
);

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store'
} as const;

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers':
    'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID',
  'access-control-expose-headers': 'Mcp-Session-Id, MCP-Protocol-Version',
  'access-control-max-age': '86400'
} as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const successResponse = (id: JsonRpcId, result: unknown): JsonRpcSuccessResponse => ({
  jsonrpc: MCP_JSONRPC_VERSION,
  id,
  result
});

const errorResponse = (
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown
): JsonRpcErrorResponse => ({
  jsonrpc: MCP_JSONRPC_VERSION,
  id,
  error: data === undefined ? { code, message } : { code, message, data }
});

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      ...JSON_HEADERS,
      'access-control-allow-origin': CORS_HEADERS['access-control-allow-origin'],
      'access-control-expose-headers': CORS_HEADERS['access-control-expose-headers']
    }
  });

const methodNotAllowed = (message: string): Response =>
  new Response(JSON.stringify({ error: message }), {
    status: 405,
    headers: {
      ...JSON_HEADERS,
      'allow': 'POST, OPTIONS',
      'access-control-allow-origin': CORS_HEADERS['access-control-allow-origin']
    }
  });

const toToolDescriptor = (tool: McpTool): Record<string, unknown> => ({
  name: tool.name,
  ...(tool.title ? { title: tool.title } : {}),
  description: tool.description,
  inputSchema: tool.inputSchema,
  ...(tool.annotations ? { annotations: tool.annotations } : {})
});

const negotiateProtocolVersion = (params: unknown): McpProtocolVersion => {
  const requested =
    isRecord(params) && typeof params.protocolVersion === 'string'
      ? params.protocolVersion
      : undefined;
  return requested && SUPPORTED_PROTOCOL_VERSION_SET.has(requested)
    ? (requested as McpProtocolVersion)
    : MCP_LATEST_PROTOCOL_VERSION;
};

async function callTool(params: unknown, options: McpServerOptions): Promise<CallToolResult> {
  if (!isRecord(params)) {
    throw new McpRpcError(
      JSON_RPC_ERROR.INVALID_PARAMS,
      'Invalid params: expected an object with "name" and optional "arguments"'
    );
  }

  const { name, arguments: rawArguments } = params;
  if (typeof name !== 'string' || name.length === 0) {
    throw new McpRpcError(JSON_RPC_ERROR.INVALID_PARAMS, 'Invalid params: "name" must be a string');
  }

  const tool = options.tools.find(candidate => candidate.name === name);
  if (!tool) {
    throw new McpRpcError(JSON_RPC_ERROR.INVALID_PARAMS, `Unknown tool: ${name}`, {
      availableTools: options.tools.map(candidate => candidate.name)
    });
  }

  if (rawArguments !== undefined && !isRecord(rawArguments)) {
    throw new McpRpcError(
      JSON_RPC_ERROR.INVALID_PARAMS,
      'Invalid params: "arguments" must be an object'
    );
  }

  const parsed = tool.parseInput(rawArguments ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue => ({
      path: issue.path.join('.'),
      message: issue.message
    }));
    throw new McpRpcError(
      JSON_RPC_ERROR.INVALID_PARAMS,
      `Invalid arguments for tool "${name}": ${issues
        .map(issue => `${issue.path || '(root)'}: ${issue.message}`)
        .join('; ')}`,
      { issues }
    );
  }

  const { path, query } = tool.buildRequest(parsed.data);
  const pathWithQuery = `${path}${buildQueryString(query)}`;

  let upstream: Response;
  try {
    upstream = await options.dispatch(pathWithQuery);
  } catch (error) {
    console.error('[mcp] Tool dispatch failed', name, pathWithQuery, error);
    return {
      content: [
        {
          type: 'text',
          text: `Failed to reach the FxEmbed API: ${
            error instanceof Error ? error.message : String(error)
          }`
        }
      ],
      isError: true
    };
  }

  const rawText = await upstream.text();
  let payload: unknown;
  let parsedBody = true;
  if (rawText !== '') {
    try {
      payload = JSON.parse(rawText);
    } catch {
      parsedBody = false;
    }
  }

  const objectPayload = parsedBody && isRecord(payload) ? payload : undefined;
  const apiCode = objectPayload?.code;
  const failed = !upstream.ok || !parsedBody || (typeof apiCode === 'number' && apiCode >= 400);

  // Keep the API's exact JSON text in `content` (no re-serialization); structuredContent is the
  // parsed object for clients that want to work with it directly.
  const text =
    rawText === ''
      ? `The FxEmbed API returned HTTP ${upstream.status} with an empty body.`
      : rawText;

  return {
    content: [{ type: 'text', text }],
    ...(objectPayload ? { structuredContent: objectPayload } : {}),
    isError: failed
  };
}

async function callMethod(
  method: string,
  params: unknown,
  options: McpServerOptions
): Promise<unknown> {
  switch (method) {
    case 'initialize': {
      return {
        protocolVersion: negotiateProtocolVersion(params),
        capabilities: { tools: { listChanged: false } },
        serverInfo: options.serverInfo,
        ...(options.instructions ? { instructions: options.instructions } : {})
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      // `params.cursor` is accepted for forward compatibility; the tool list is not paginated.
      return { tools: options.tools.map(toToolDescriptor) };
    case 'tools/call':
      return callTool(params, options);
    default:
      throw new McpRpcError(JSON_RPC_ERROR.METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

/**
 * Handles one JSON-RPC message. Returns the response to send, or `undefined` when the message was
 * a notification (or a client response) that must not be answered.
 */
async function processMessage(
  message: unknown,
  options: McpServerOptions
): Promise<JsonRpcResponse | undefined> {
  if (!isRecord(message)) {
    return errorResponse(
      null,
      JSON_RPC_ERROR.INVALID_REQUEST,
      'Invalid Request: expected a JSON-RPC message object'
    );
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
  const rawId = message.id;
  const id: JsonRpcId =
    typeof rawId === 'string' || typeof rawId === 'number' || rawId === null ? rawId : null;

  if (message.jsonrpc !== MCP_JSONRPC_VERSION) {
    return errorResponse(
      id,
      JSON_RPC_ERROR.INVALID_REQUEST,
      'Invalid Request: "jsonrpc" must be "2.0"'
    );
  }

  if (typeof message.method !== 'string') {
    // Responses from the client (to server-initiated requests) are accepted and ignored.
    if ('result' in message || 'error' in message) return undefined;
    return errorResponse(id, JSON_RPC_ERROR.INVALID_REQUEST, 'Invalid Request: missing "method"');
  }

  if (hasId && rawId !== null && typeof rawId !== 'string' && typeof rawId !== 'number') {
    return errorResponse(
      null,
      JSON_RPC_ERROR.INVALID_REQUEST,
      'Invalid Request: "id" must be a string, number, or null'
    );
  }

  // Notifications (no "id") never receive a response, even for unknown methods.
  if (!hasId) return undefined;

  try {
    const result = await callMethod(message.method, message.params, options);
    return successResponse(id, result);
  } catch (error) {
    if (error instanceof McpRpcError) {
      return errorResponse(id, error.code, error.message, error.data);
    }
    console.error('[mcp] Internal error handling', message.method, error);
    return errorResponse(id, JSON_RPC_ERROR.INTERNAL_ERROR, 'Internal error');
  }
}

async function handlePost(request: Request, options: McpServerOptions): Promise<Response> {
  const protocolVersionHeader = request.headers.get(MCP_PROTOCOL_VERSION_HEADER);
  if (protocolVersionHeader && !SUPPORTED_PROTOCOL_VERSION_SET.has(protocolVersionHeader)) {
    return jsonResponse(
      errorResponse(
        null,
        JSON_RPC_ERROR.INVALID_REQUEST,
        `Unsupported ${MCP_PROTOCOL_VERSION_HEADER}: ${protocolVersionHeader}`,
        { supported: MCP_SUPPORTED_PROTOCOL_VERSIONS }
      ),
      400
    );
  }

  const contentType = request.headers.get('content-type');
  if (contentType && !contentType.toLowerCase().includes('application/json')) {
    return jsonResponse(
      errorResponse(
        null,
        JSON_RPC_ERROR.INVALID_REQUEST,
        'Unsupported Media Type: send JSON-RPC messages with Content-Type: application/json'
      ),
      415
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(
      errorResponse(
        null,
        JSON_RPC_ERROR.PARSE_ERROR,
        'Parse error: request body is not valid JSON'
      ),
      400
    );
  }

  if (Array.isArray(body)) {
    if (body.length === 0) {
      return jsonResponse(
        errorResponse(null, JSON_RPC_ERROR.INVALID_REQUEST, 'Invalid Request: empty batch'),
        400
      );
    }
    const responses: JsonRpcResponse[] = [];
    for (const message of body) {
      const response = await processMessage(message, options);
      if (response) responses.push(response);
    }
    if (responses.length === 0) {
      return new Response(null, {
        status: 202,
        headers: { 'access-control-allow-origin': CORS_HEADERS['access-control-allow-origin'] }
      });
    }
    return jsonResponse(responses);
  }

  const response = await processMessage(body, options);
  if (!response) {
    // Notification or client response: Acknowledge with 202 and no body.
    return new Response(null, {
      status: 202,
      headers: { 'access-control-allow-origin': CORS_HEADERS['access-control-allow-origin'] }
    });
  }
  return jsonResponse(response);
}

/**
 * Entry point for the MCP Streamable HTTP endpoint. Mount it on a POST-accepting route
 * (e.g. `app.all('/mcp', c => handleMcpRequest(c.req.raw, options))`).
 */
export async function handleMcpRequest(
  request: Request,
  options: McpServerOptions
): Promise<Response> {
  switch (request.method.toUpperCase()) {
    case 'POST':
      return handlePost(request, options);
    case 'OPTIONS':
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    case 'GET':
      return methodNotAllowed(
        'This MCP endpoint answers JSON-RPC requests via POST and does not offer an SSE stream.'
      );
    case 'DELETE':
      return methodNotAllowed(
        'This MCP endpoint is stateless, so there is no session to terminate.'
      );
    default:
      return methodNotAllowed(`Method ${request.method} is not allowed on the MCP endpoint.`);
  }
}
