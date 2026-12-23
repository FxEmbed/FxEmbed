import { z } from 'zod';

/** Query-string values a tool can produce for the internal API request. */
export type QueryValue = string | number | boolean | undefined;

/** An internal API request: a path inside the API app plus query parameters. */
export interface McpToolRequest {
  /** Path within the API app, e.g. `/2/status/20` (placeholder values already URL-encoded). */
  path: string;
  query?: Record<string, QueryValue>;
}

/** Optional MCP tool hints (see the MCP `ToolAnnotations` schema). */
export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpTool {
  name: string;
  title?: string;
  description: string;
  /** JSON Schema (draft 2020-12) describing the tool arguments. */
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  parseInput: (args: unknown) => z.ZodSafeParseResult<Record<string, unknown>>;
  buildRequest: (args: Record<string, unknown>) => McpToolRequest;
}

interface DefineToolOptions<Shape extends z.ZodRawShape> {
  name: string;
  title?: string;
  description: string;
  /** API route template, e.g. `/2/status/{id}`. Placeholders are filled from the input args. */
  path: string;
  /** Argument schema. Every key not used as a path placeholder is sent as a query parameter. */
  input: z.ZodObject<Shape>;
  annotations?: McpToolAnnotations;
}

const READ_ONLY_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
};

/**
 * Build an MCP tool from an API route template and a zod argument schema.
 *
 * Path placeholders are replaced with the URL-encoded argument; all remaining arguments are
 * passed through as query parameters, so tool arguments mirror the FxEmbed API v2 parameters.
 */
export const defineTool = <Shape extends z.ZodRawShape>({
  name,
  title,
  description,
  path,
  input,
  annotations
}: DefineToolOptions<Shape>): McpTool => {
  const pathParamNames = new Set(Array.from(path.matchAll(/\{([^}]+)\}/g), match => match[1]));

  // zod v4 emits JSON Schema for tool clients; strip the `$schema` pointer, the MCP schema
  // already describes the dialect.
  const inputSchema = z.toJSONSchema(input, { io: 'input' }) as Record<string, unknown>;
  delete inputSchema.$schema;

  return {
    name,
    title,
    description,
    inputSchema,
    annotations: annotations ?? READ_ONLY_ANNOTATIONS,
    parseInput: args => input.safeParse(args),
    buildRequest: args => {
      let resolvedPath = path;
      const query: Record<string, QueryValue> = {};
      for (const [key, value] of Object.entries(args)) {
        if (value === undefined) continue;
        if (pathParamNames.has(key)) {
          resolvedPath = resolvedPath.replace(`{${key}}`, encodeURIComponent(String(value)));
        } else {
          query[key] = value as QueryValue;
        }
      }
      return { path: resolvedPath, query };
    }
  };
};

/**
 * Rebase a tool catalog for an aggregating host (the Atmosphere API): prefix tool names and move
 * the `/2/…` path under `pathBase` (e.g. `/2/twitter`, `/2/bluesky`).
 */
export const rebaseTools = (
  tools: McpTool[],
  { pathBase, namePrefix = '' }: { pathBase: string; namePrefix?: string }
): McpTool[] =>
  tools.map(tool => ({
    ...tool,
    name: `${namePrefix}${tool.name}`,
    buildRequest: args => {
      const request = tool.buildRequest(args);
      return { ...request, path: `${pathBase}${request.path.replace(/^\/2/, '')}` };
    }
  }));

/** Serialize tool query arguments into a query string (empty string when there is none). */
export const buildQueryString = (query: Record<string, QueryValue> | undefined): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    params.set(key, typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value));
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
};
