import type { Context, ExecutionContext } from 'hono';
import type { McpDispatcher } from './server';

/** User-Agent for the in-process API requests made on behalf of MCP tool calls. */
export const MCP_INTERNAL_USER_AGENT = 'FxEmbed-MCP/1.0 (+https://github.com/FxEmbed/FxEmbed)';

/** Structural subset of a Hono app the dispatcher needs. */
export interface InternalApiApp {
  fetch: (
    request: Request,
    env?: unknown,
    executionCtx?: ExecutionContext
  ) => Response | Promise<Response>;
}

const executionCtxOf = (c: Context): ExecutionContext | undefined => {
  try {
    return c.executionCtx;
  } catch {
    // No ExecutionContext (e.g. tests calling the Hono app directly).
    return undefined;
  }
};

const resolveOrigin = (baseUrl: string, fallbackOrigin: string): string => {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return fallbackOrigin;
  }
};

/**
 * Calls the in-process API app with the env / execution context of the incoming MCP request.
 * `baseUrl` only supplies the URL origin; the API app routes on the path.
 */
export const createInternalDispatcher = (
  apiApp: InternalApiApp,
  c: Context,
  baseUrl: string,
  fallbackOrigin: string
): McpDispatcher => {
  const origin = resolveOrigin(baseUrl, fallbackOrigin);
  const env = c.env;
  return async (pathWithQuery: string) => {
    const url = new URL(pathWithQuery, `${origin}/`);
    const request = new Request(url, {
      method: 'GET',
      headers: {
        'user-agent': MCP_INTERNAL_USER_AGENT,
        'accept': 'application/json'
      }
    });
    return apiApp.fetch(request, env, executionCtxOf(c));
  };
};
