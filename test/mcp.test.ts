import { afterEach, describe, expect, test, vi } from 'vitest';
import { app } from '../src/worker';
import harness from './helpers/harness';
import threadSingle from './fixtures/bluesky/thread-single.json';
import { MCP_LATEST_PROTOCOL_VERSION } from '../src/mcp/protocol';
import { twitterTools } from '../src/mcp/catalog/twitter';
import { atmosphereTools } from '../src/mcp/catalog/atmosphere';
import { buildQueryString } from '../src/mcp/tools';

const API_MCP = 'https://api.fxtwitter.com/mcp';
const BSKY_MCP = 'https://api.fxbsky.app/mcp';
const ATMOSPHERE_MCP = 'https://api.atmosphere.tools/mcp';

const baseHeaders = {
  'User-Agent': 'FxEmbedTest/1.0',
  'Content-Type': 'application/json',
  'Accept': 'application/json, text/event-stream'
};

type JsonRpcResponse = {
  jsonrpc?: string;
  id?: string | number | null;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
};

const post = (url: string, message: unknown, extraHeaders: Record<string, string> = {}) =>
  app.request(
    new Request(url, {
      method: 'POST',
      headers: { ...baseHeaders, ...extraHeaders },
      body: JSON.stringify(message)
    }),
    undefined,
    harness
  );

const rpc = (url: string, method: string, params?: unknown, id: string | number = 1) =>
  post(url, {
    jsonrpc: '2.0',
    id,
    method,
    ...(params !== undefined ? { params } : {})
  });

const callTool = (url: string, name: string, args: unknown) =>
  rpc(url, 'tools/call', { name, arguments: args }, 'call-1');

const readJson = async <T = JsonRpcResponse>(res: Response): Promise<T> => (await res.json()) as T;

const initialize = (url: string, protocolVersion = '2025-06-18') =>
  post(url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'vitest', version: '1.0.0' }
    }
  });

const mockBlueskyThread = () =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (u.includes('app.bsky.feed.getPostThread')) {
      return new Response(JSON.stringify(threadSingle), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (u.includes('app.bsky.actor.getProfiles')) {
      return new Response(JSON.stringify({ profiles: [] }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MCP on the FxTwitter API host (api.fxtwitter.com/mcp)', () => {
  test('initialize negotiates the protocol and advertises tools', async () => {
    const res = await initialize(API_MCP);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');

    const body = await readJson(res);
    expect(body.jsonrpc).toBe('2.0');
    expect(body.id).toBe(1);
    expect(body.result.protocolVersion).toBe('2025-06-18');
    expect(body.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(body.result.serverInfo).toEqual({
      name: 'fxtwitter',
      title: 'FxTwitter API',
      version: '2.0.0'
    });
    expect(typeof body.result.instructions).toBe('string');
  });

  test('initialize falls back to the latest protocol for unknown client versions', async () => {
    const body = await readJson(await initialize(API_MCP, '1999-01-01'));
    expect(body.result.protocolVersion).toBe(MCP_LATEST_PROTOCOL_VERSION);
  });

  test('notifications/initialized is acknowledged with 202 and no body', async () => {
    const res = await post(API_MCP, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe('');
  });

  test('ping returns an empty result', async () => {
    const body = await readJson(await rpc(API_MCP, 'ping', undefined, 'ping-1'));
    expect(body.id).toBe('ping-1');
    expect(body.result).toEqual({});
  });

  test('tools/list returns the FxTwitter catalog with JSON Schema inputs', async () => {
    const body = await readJson(await rpc(API_MCP, 'tools/list', {}, 'list-1'));
    const tools = body.result.tools as Array<{
      name: string;
      title?: string;
      description: string;
      inputSchema: Record<string, any>;
      annotations?: Record<string, unknown>;
    }>;
    const names = tools.map(tool => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'get_post',
        'get_thread',
        'get_conversation',
        'get_profile',
        'get_profile_posts',
        'search_posts',
        'get_trends'
      ])
    );
    expect(new Set(names).size).toBe(names.length);

    const getPost = tools.find(tool => tool.name === 'get_post')!;
    expect(getPost.inputSchema.type).toBe('object');
    expect(getPost.inputSchema.$schema).toBeUndefined();
    expect(getPost.inputSchema.required).toEqual(['id']);
    expect(getPost.inputSchema.properties.id.type).toBe('string');
    expect(getPost.inputSchema.properties.lang.type).toBe('string');
    expect(getPost.inputSchema.properties.captions.type).toBe('boolean');
    expect(getPost.annotations?.readOnlyHint).toBe(true);
    expect(getPost.description.length).toBeGreaterThan(10);
  });

  test('tools/call get_post returns the same payload as the REST API', async () => {
    const res = await callTool(API_MCP, 'get_post', { id: '20' });
    expect(res.status).toBe(200);

    const body = await readJson(res);
    expect(body.id).toBe('call-1');
    const result = body.result;
    expect(result.isError).toBe(false);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');

    const payload = JSON.parse(result.content[0].text);
    expect(payload).toEqual(result.structuredContent);
    expect(payload.code).toBe(200);
    expect(payload.status.id).toBe('20');
    expect(payload.status.quotes).toBe(2886);
  });

  test('tools/call forwards query arguments to the API', async () => {
    const body = await readJson(
      await callTool(API_MCP, 'get_trends', { type: 'trending', count: 5 })
    );
    expect(body.result.isError).toBe(false);
    const payload = JSON.parse(body.result.content[0].text);
    expect(payload.code).toBe(200);
    expect(payload.timeline_type).toBe('trending');
    expect(payload.trends.length).toBeGreaterThanOrEqual(2);
  });

  test('tools/call rejects enum values outside the API parameters', async () => {
    const body = await readJson(await callTool(API_MCP, 'get_trends', { type: 'bogus' }));
    expect(body.error?.code).toBe(-32602);
  });

  test('tools/call reports search as a tool error while X search is disabled', async () => {
    const body = await readJson(await callTool(API_MCP, 'search_posts', { q: 'puppies' }));
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.code).toBe(503);
  });

  test('tools/call rejects invalid arguments with JSON-RPC -32602', async () => {
    const badId = await readJson(await callTool(API_MCP, 'get_post', { id: 'not-a-number' }));
    expect(badId.error?.code).toBe(-32602);
    expect(badId.error?.message).toContain('Invalid arguments');

    const missing = await readJson(await callTool(API_MCP, 'get_post', {}));
    expect(missing.error?.code).toBe(-32602);

    const outOfRange = await readJson(
      await callTool(API_MCP, 'get_profile_posts', { handle: 'jack', count: 5000 })
    );
    expect(outOfRange.error?.code).toBe(-32602);
  });

  test('tools/call rejects unknown tools with JSON-RPC -32602', async () => {
    const body = await readJson(await callTool(API_MCP, 'does_not_exist', {}));
    expect(body.error?.code).toBe(-32602);
    expect(body.error?.message).toContain('Unknown tool');
  });

  test('unknown methods return JSON-RPC -32601', async () => {
    const body = await readJson(await rpc(API_MCP, 'prompts/list', {}, 7));
    expect(body.id).toBe(7);
    expect(body.error?.code).toBe(-32601);
  });

  test('malformed JSON returns HTTP 400 with a parse error', async () => {
    const res = await app.request(
      new Request(API_MCP, { method: 'POST', headers: baseHeaders, body: '{"jsonrpc":' }),
      undefined,
      harness
    );
    expect(res.status).toBe(400);
    const body = await readJson(res);
    expect(body.id).toBeNull();
    expect(body.error?.code).toBe(-32700);
  });

  test('invalid JSON-RPC envelopes return -32600', async () => {
    const body = await readJson(await post(API_MCP, { jsonrpc: '1.0', id: 3, method: 'ping' }));
    expect(body.error?.code).toBe(-32600);
  });

  test('unsupported MCP-Protocol-Version headers are rejected, supported ones pass', async () => {
    const bad = await post(
      API_MCP,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { 'mcp-protocol-version': '1999-01-01' }
    );
    expect(bad.status).toBe(400);
    const badBody = await readJson(bad);
    expect(badBody.error?.code).toBe(-32600);

    const good = await post(
      API_MCP,
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { 'mcp-protocol-version': '2025-06-18' }
    );
    expect(good.status).toBe(200);
  });

  test('batches are answered with a response array (notifications skipped)', async () => {
    const res = await post(API_MCP, [
      { jsonrpc: '2.0', id: 'b1', method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'b2', method: 'tools/list' }
    ]);
    const body = await readJson<JsonRpcResponse[]>(res);
    expect(Array.isArray(body)).toBe(true);
    expect(body.map(item => item.id)).toEqual(['b1', 'b2']);
  });

  test('GET and DELETE answer 405; OPTIONS answers 204 with CORS headers', async () => {
    const getRes = await app.request(
      new Request(API_MCP, { method: 'GET', headers: { 'User-Agent': 'FxEmbedTest/1.0' } }),
      undefined,
      harness
    );
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toContain('POST');

    const deleteRes = await app.request(
      new Request(API_MCP, { method: 'DELETE', headers: { 'User-Agent': 'FxEmbedTest/1.0' } }),
      undefined,
      harness
    );
    expect(deleteRes.status).toBe(405);

    const optionsRes = await app.request(
      new Request(API_MCP, { method: 'OPTIONS', headers: { 'User-Agent': 'FxEmbedTest/1.0' } }),
      undefined,
      harness
    );
    expect(optionsRes.status).toBe(204);
    expect(optionsRes.headers.get('access-control-allow-methods')).toContain('POST');
  });

  test('POST to /mcp/ (trailing slash) reaches the endpoint', async () => {
    const res = await rpc('https://api.fxtwitter.com/mcp/', 'ping', undefined, 'slash');
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body.id).toBe('slash');
    expect(body.result).toEqual({});
  });

  test('the path-prefixed endpoint (/api/mcp) works on a host without a realm', async () => {
    const res = await post('https://fxembed-test.workers.dev/api/mcp', {
      jsonrpc: '2.0',
      id: 'prefix',
      method: 'tools/list'
    });
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body.result.tools.length).toBeGreaterThan(0);
  });
});

describe('MCP on the FxBluesky API host (api.fxbsky.app/mcp)', () => {
  test('initialize identifies the FxBluesky server', async () => {
    const body = await readJson(await initialize(BSKY_MCP));
    expect(body.result.serverInfo.name).toBe('fxbluesky');
    expect(body.result.capabilities.tools).toBeTruthy();
  });

  test('tools/list exposes the Bluesky catalog', async () => {
    const body = await readJson(await rpc(BSKY_MCP, 'tools/list', {}, 1));
    const names = (body.result.tools as Array<{ name: string }>).map(tool => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'get_bluesky_post',
        'get_bluesky_thread',
        'get_bluesky_profile',
        'search_bluesky_posts',
        'get_bluesky_trends'
      ])
    );
    expect(names).not.toContain('get_post');
  });

  test('tools/call get_bluesky_post returns the API payload', async () => {
    mockBlueskyThread();
    const body = await readJson(
      await callTool(BSKY_MCP, 'get_bluesky_post', { handle: 'author.test', rkey: 'rkeymain' })
    );
    const result = body.result;
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.code).toBe(200);
    expect(payload.status.id).toBe('rkeymain');
  });
});

describe('MCP on the Atmosphere API host (api.atmosphere.tools/mcp)', () => {
  test('tools/list combines Twitter, Bluesky and TikTok tools with unique names', async () => {
    const body = await readJson(await rpc(ATMOSPHERE_MCP, 'tools/list', {}, 1));
    const names = (body.result.tools as Array<{ name: string }>).map(tool => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'twitter_get_post',
        'twitter_get_profile',
        'get_bluesky_post',
        'search_bluesky_posts',
        'get_tiktok_post',
        'get_tiktok_profile'
      ])
    );
    expect(names).not.toContain('get_post');
    expect(new Set(names).size).toBe(names.length);
  });

  test('tools/call twitter_get_post is forwarded to the FxTwitter API app', async () => {
    const body = await readJson(await callTool(ATMOSPHERE_MCP, 'twitter_get_post', { id: '20' }));
    expect(body.result.isError).toBe(false);
    const payload = JSON.parse(body.result.content[0].text);
    expect(payload.code).toBe(200);
    expect(payload.status.id).toBe('20');
    expect(payload.status.quotes).toBe(2886);
  });

  test('tools/call get_bluesky_post is forwarded to the FxBluesky API app', async () => {
    mockBlueskyThread();
    const body = await readJson(
      await callTool(ATMOSPHERE_MCP, 'get_bluesky_post', {
        handle: 'author.test',
        rkey: 'rkeymain'
      })
    );
    expect(body.result.isError).toBe(false);
    const payload = JSON.parse(body.result.content[0].text);
    expect(payload.code).toBe(200);
    expect(payload.status.id).toBe('rkeymain');
  });
});

describe('MCP tool request building', () => {
  test('path placeholders are encoded and remaining arguments become query parameters', () => {
    const tool = twitterTools.find(candidate => candidate.name === 'get_post')!;
    const parsed = tool.parseInput({
      id: '20',
      lang: 'zh-cn',
      captions: true,
      about_account: false
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const request = tool.buildRequest(parsed.data);
    expect(request).toEqual({
      path: '/2/status/20',
      query: { lang: 'zh-cn', captions: true, about_account: false }
    });
    expect(buildQueryString(request.query)).toBe('?lang=zh-cn&captions=true&about_account=false');
  });

  test('atmosphere tools are rebased under their provider paths', () => {
    const build = (name: string, args: Record<string, unknown>) => {
      const tool = atmosphereTools.find(candidate => candidate.name === name)!;
      const parsed = tool.parseInput(args);
      expect(parsed.success).toBe(true);
      if (!parsed.success) throw new Error('unreachable');
      return tool.buildRequest(parsed.data);
    };

    expect(build('twitter_get_post', { id: '20' })).toEqual({
      path: '/2/twitter/status/20',
      query: {}
    });
    expect(build('get_bluesky_post', { handle: 'author.test', rkey: 'rkeymain' })).toEqual({
      path: '/2/bluesky/status/author.test/rkeymain',
      query: {}
    });
    expect(build('get_tiktok_post', { id: '123' })).toEqual({
      path: '/2/tiktok/status/123',
      query: {}
    });
  });
});
