import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorizationServerMetadata, authorizeLocation, protectedResourceMetadata, registerClient, tokenForm } from '../lambda/mcp/oauth';
import { handleMessage, type Backend } from '../lambda/mcp/protocol';
import { bearerToken, roleFromGroups } from '../lambda/mcp/auth';
import { TOOLS } from '../lambda/mcp/tools';

const BASE = 'https://mcp.lists.example.com';
const CLIENT = 'client123';
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';

test('discovery documents point at each other and at the /mcp address', () => {
  const prm = protectedResourceMetadata(BASE);
  assert.equal(prm.resource, `${BASE}/mcp`);
  assert.deepEqual(prm.authorization_servers, [BASE]);
  const as = authorizationServerMetadata(BASE);
  assert.equal(as.issuer, BASE);
  assert.equal(as.authorization_endpoint, `${BASE}/authorize`);
  assert.equal(as.token_endpoint, `${BASE}/token`);
  assert.equal(as.registration_endpoint, `${BASE}/register`);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(!as.scopes_supported.includes('offline_access'), 'Cognito would refuse offline_access');
});

test('registration only accepts Claude\'s callback addresses', () => {
  const ok = registerClient({ redirect_uris: [CLAUDE, 'https://claude.com/api/mcp/auth_callback'], client_name: 'Claude' }, CLIENT);
  assert.equal(ok.status, 201);
  assert.equal(ok.body.client_id, CLIENT);
  assert.equal(ok.body.token_endpoint_auth_method, 'none');
  for (const bad of [null, {}, { redirect_uris: [] }, { redirect_uris: ['https://evil.example/cb'] }, { redirect_uris: [CLAUDE, 'http://localhost:1/cb'] }, { redirect_uris: CLAUDE }]) {
    assert.equal(registerClient(bad, CLIENT).status, 400, JSON.stringify(bad));
  }
});

const goodQuery = { client_id: CLIENT, response_type: 'code', redirect_uri: CLAUDE, state: 's1', code_challenge: 'abc', code_challenge_method: 'S256', scope: 'openid email', resource: `${BASE}/mcp` };

test('authorize goes to Cognito without the resource parameter', () => {
  const r = authorizeLocation('https://login.example', goodQuery, CLIENT);
  assert.ok('location' in r);
  const url = new URL((r as { location: string }).location);
  assert.equal(url.origin + url.pathname, 'https://login.example/oauth2/authorize');
  assert.equal(url.searchParams.get('resource'), null);
  assert.equal(url.searchParams.get('state'), 's1');
  assert.equal(url.searchParams.get('code_challenge'), 'abc');
});

test('authorize refuses other clients, other redirects and a missing PKCE challenge', () => {
  for (const change of [{ client_id: 'other' }, { redirect_uri: 'https://evil.example/cb' }, { response_type: 'token' }, { code_challenge: undefined }, { code_challenge_method: 'plain' }]) {
    assert.ok('error' in authorizeLocation('https://login.example', { ...goodQuery, ...change }, CLIENT), JSON.stringify(change));
  }
});

test('token requests are rebuilt: only known fields, no resource', () => {
  const code = new URLSearchParams({ grant_type: 'authorization_code', client_id: CLIENT, code: 'c', redirect_uri: CLAUDE, code_verifier: 'v', resource: `${BASE}/mcp`, evil: 'x' });
  const r = tokenForm(code, CLIENT) as { form: URLSearchParams };
  assert.deepEqual([...r.form.keys()].sort(), ['client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri']);
  const refresh = tokenForm(new URLSearchParams({ grant_type: 'refresh_token', client_id: CLIENT, refresh_token: 'r', resource: 'x' }), CLIENT) as { form: URLSearchParams };
  assert.deepEqual([...refresh.form.keys()].sort(), ['client_id', 'grant_type', 'refresh_token']);
  for (const bad of [
    new URLSearchParams({ grant_type: 'authorization_code', client_id: 'other', code: 'c', redirect_uri: CLAUDE, code_verifier: 'v' }),
    new URLSearchParams({ grant_type: 'authorization_code', client_id: CLIENT, code: 'c', redirect_uri: 'https://evil.example', code_verifier: 'v' }),
    new URLSearchParams({ grant_type: 'authorization_code', client_id: CLIENT, code: 'c', redirect_uri: CLAUDE }),
    new URLSearchParams({ grant_type: 'client_credentials', client_id: CLIENT }),
  ]) assert.ok('error' in tokenForm(bad, CLIENT));
});

test('roles come from the token groups, bearer tokens from the header', () => {
  assert.equal(roleFromGroups(['Admins']), 'ADMIN');
  assert.equal(roleFromGroups(['Users', 'Other']), 'USER');
  assert.equal(roleFromGroups(['Admins', 'Users']), 'ADMIN');
  for (const none of [undefined, null, [], 'Admins', ['admins']]) assert.equal(roleFromGroups(none), 'GUEST');
  assert.equal(bearerToken('Bearer abc.def-ghi_jkl'), 'abc.def-ghi_jkl');
  assert.equal(bearerToken('bearer abc'), 'abc');
  for (const bad of [undefined, '', 'Basic abc', 'Bearer', 'Bearer a b']) assert.equal(bearerToken(bad), null, String(bad));
});

const backend: Backend = {
  tools: [{ name: 'echo', description: 'x', inputSchema: { type: 'object' } }],
  callTool: async (name, args) => ({ content: [{ type: 'text', text: `${name}:${JSON.stringify(args)}` }] }),
};
const rpc = (m: unknown) => handleMessage(m, backend, 'test') as Promise<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any

test('initialize answers with a version we speak', async () => {
  const a = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(a.result.protocolVersion, '2025-03-26');
  assert.deepEqual(a.result.capabilities, { tools: { listChanged: false } });
  const b = await rpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(b.result.protocolVersion, '2025-06-18');
});

test('tools are listed and called; unknown ones are refused', async () => {
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools[0].name, 'echo');
  const call = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { a: 1 } } });
  assert.equal(call.result.content[0].text, 'echo:{"a":1}');
  assert.equal((await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nope' } })).error.code, -32602);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: [] } })).error.code, -32602);
});

test('notifications get no answer, bad messages and unknown methods get errors', async () => {
  assert.equal(await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'resources/list' })).error.code, -32601);
  assert.equal((await rpc('nonsense')).error.code, -32600);
  assert.equal((await rpc({ id: 1, method: 'ping' })).error.code, -32600);
  assert.deepEqual((await rpc({ jsonrpc: '2.0', id: 5, method: 'ping' })).result, {});
});

test('every tool is well formed, and none deletes anything', () => {
  const names = TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const t of TOOLS) {
    const schema = t.inputSchema as { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    assert.equal(schema.type, 'object', t.name);
    assert.equal(schema.additionalProperties, false, t.name);
    for (const r of schema.required) assert.ok(r in schema.properties, `${t.name}.${r}`);
    assert.ok(t.description.length > 10, t.name);
    assert.ok(!/delete|remove/i.test(t.name), t.name);
    assert.equal((t.annotations as { destructiveHint?: boolean }).destructiveHint ?? false, false, t.name);
  }
});

// --- the HTTP side, with a pretend API Gateway event
process.env.MCP_BASE = BASE;
process.env.MCP_CLIENT_ID = CLIENT;
process.env.COGNITO_BASE = 'https://login.example';
process.env.USER_POOL_ID = 'eu-west-1_TESTPOOL1';
const ev = (method: string, path: string, extra: Record<string, unknown> = {}) =>
  ({ rawPath: path, requestContext: { http: { method } }, headers: {}, isBase64Encoded: false, ...extra }) as never;
const call = async (e: never) => {
  const { handler } = await import('../lambda/mcp/index.js');
  return (await handler(e)) as { statusCode: number; headers?: Record<string, string>; body?: string };
};

test('discovery and the OAuth endpoints answer over HTTP', async () => {
  const prm = await call(ev('GET', '/.well-known/oauth-protected-resource'));
  assert.equal(prm.statusCode, 200);
  assert.equal(JSON.parse(prm.body!).resource, `${BASE}/mcp`);
  assert.equal((await call(ev('GET', '/.well-known/oauth-protected-resource/mcp'))).statusCode, 200);
  assert.equal(JSON.parse((await call(ev('GET', '/.well-known/oauth-authorization-server'))).body!).issuer, BASE);

  const reg = await call(ev('POST', '/register', { body: JSON.stringify({ redirect_uris: [CLAUDE] }) }));
  assert.equal(reg.statusCode, 201);
  assert.equal((await call(ev('POST', '/register', { body: '{not json' }))).statusCode, 400);

  const auth = await call(ev('GET', '/authorize', { queryStringParameters: goodQuery }));
  assert.equal(auth.statusCode, 302);
  const to = new URL(auth.headers!.location);
  assert.equal(`${to.origin}${to.pathname}`, 'https://login.example/oauth2/authorize');
  assert.equal((await call(ev('GET', '/authorize', { queryStringParameters: { ...goodQuery, redirect_uri: 'https://evil.example' } }))).statusCode, 400);
  assert.equal((await call(ev('POST', '/token', { body: 'grant_type=client_credentials&client_id=client123' }))).statusCode, 400);
});

test('the MCP endpoint wants a valid token and says where to sign in', async () => {
  const want = `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`;
  for (const headers of [{}, { authorization: 'Bearer not.a.jwt' }, { authorization: 'Basic abc' }]) {
    const r = await call(ev('POST', '/mcp', { headers, body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}' }));
    assert.equal(r.statusCode, 401, JSON.stringify(headers));
    assert.equal(r.headers!['www-authenticate'], want);
  }
  const get = await call(ev('GET', '/mcp'));
  assert.equal(get.statusCode, 405);
  assert.equal(get.headers!.allow, 'POST');
  assert.equal((await call(ev('GET', '/nope'))).statusCode, 404);
  assert.equal((await call(ev('POST', '/mcp', { body: 'x'.repeat(100_001) }))).statusCode, 413);
});
