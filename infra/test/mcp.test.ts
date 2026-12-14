import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  answerConsent,
  authorizationServerMetadata,
  checkRedirectUri,
  finishSignIn,
  parseClient,
  protectedResourceMetadata,
  redirectMatches,
  registerClient,
  startAuthorize,
  tokenRequest,
  withParams,
  bindingOk,
  clientTokenAnswer,
  cookieName,
  hashNonce,
  newNonce,
  openRefreshToken,
  sealRefreshToken,
} from '../lambda/mcp/oauth';
import { consentPage, describeTarget, escapeHtml } from '../lambda/mcp/consent';
import { notExpired, sign, verify } from '../lambda/mcp/signing';
import { handleBatch, handleMessage, MAX_BATCH, type Backend } from '../lambda/mcp/protocol';
import { bearerToken, roleFromGroups } from '../lambda/mcp/auth';
import { TOOLS } from '../lambda/mcp/tools';

const BASE = 'https://mcp.lists.example.com';
const KEY = Buffer.from('k'.repeat(48));
const OTHER_KEY = Buffer.from('z'.repeat(48));
const COGNITO = { base: 'https://login.example', clientId: 'cognito-client', callback: `${BASE}/callback` };
const NOW = 1_800_000_000_000;
const VERIFIER = 'v'.repeat(50);
const CHALLENGE = 'c'.repeat(43);
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';

const register = (uris: string[], name = 'Some App') => (registerClient({ redirect_uris: uris, client_name: name }, KEY, NOW).body as { client_id: string }).client_id;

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

test('signed tokens only verify for their own purpose and key, and expire', () => {
  const t = sign('client', KEY, { a: 1 });
  assert.deepEqual(verify('client', KEY, t), { a: 1 });
  assert.equal(verify('request', KEY, t), null, 'another purpose');
  assert.equal(verify('client', OTHER_KEY, t), null, 'another key');
  const [body, sig] = t.split('.');
  assert.equal(verify('client', KEY, `${Buffer.from('{"a":2}').toString('base64url')}.${sig}`), null, 'changed payload');
  assert.equal(verify('client', KEY, `${body}.${sig.slice(0, -2)}AA`), null, 'changed signature');
  for (const bad of [undefined, null, 5, '', 'x', 'a.b.c', `${body}.`, '.'.repeat(3), 'x'.repeat(9000)]) assert.equal(verify('client', KEY, bad), null, String(bad));
  assert.equal(notExpired({ exp: NOW / 1000 + 5 }, NOW), true);
  assert.equal(notExpired({ exp: NOW / 1000 - 5 }, NOW), false);
  assert.equal(notExpired({}, NOW), false);
});

test('return addresses: https, this computer, and app schemes; nothing that runs code', () => {
  for (const ok of [CLAUDE, 'https://chatgpt.com/connector/oauth/abc', 'http://localhost:3118/callback', 'http://127.0.0.1/callback', 'http://[::1]:8080/cb', 'cursor://anysphere.cursor-retrieval/oauth/user-x/callback', 'vscode://vscode.github-authentication/did-authenticate', 'com.example.app://oauth/callback', 'claude://oauth/cb']) {
    assert.ok(checkRedirectUri(ok), ok);
  }
  for (const bad of ['http://evil.example/cb', 'javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', 'ftp://x.example/', 'https://u:p@x.example/', 'https://x.example/cb#frag', 'https://x.example/cb\nHost: y', 'https://x.example/ cb', 'not a url', '', 5, null, 'https://x.example/' + 'a'.repeat(300), 'chrome-extension://abc/cb', 'microsoft-edge:https://evil.example/cb', 'googlechromes://evil.example/cb', 'x-safari-https://evil.example/cb', 'opera-https://evil.example/cb', 'firefox://open-url?url=https://evil.example', 'intent://evil#Intent;scheme=https;end', 'ms-excel:ofe|u|https://evil.example/x', 'somerandomapp://cb']) {
    assert.equal(checkRedirectUri(bad), null, String(bad));
  }
});

test('a registered address matches exactly; only a portless address on this computer matches any port', () => {
  assert.ok(redirectMatches([CLAUDE], CLAUDE));
  assert.ok(!redirectMatches([CLAUDE], 'https://claude.ai/api/mcp/other'));
  assert.ok(!redirectMatches([CLAUDE], `${CLAUDE}?x=1`));
  assert.ok(redirectMatches(['http://127.0.0.1/callback'], 'http://127.0.0.1:54321/callback'));
  assert.ok(!redirectMatches(['http://127.0.0.1/callback'], 'http://127.0.0.1:54321/other'));
  assert.ok(!redirectMatches(['http://127.0.0.1/callback'], 'http://localhost:54321/callback'), 'a different host');
  assert.ok(!redirectMatches(['http://127.0.0.1:3000/callback'], 'http://127.0.0.1:3001/callback'), 'a registered port is exact');
  assert.ok(!redirectMatches(['https://x.example/cb'], 'https://x.example:8443/cb'), 'no port games off this computer');
  assert.ok(!redirectMatches([CLAUDE], 'javascript:alert(1)'));
  assert.ok(!redirectMatches([], CLAUDE));
});

test('registration issues a signed client id for valid return addresses only', () => {
  const ok = registerClient({ redirect_uris: [CLAUDE, 'http://127.0.0.1/callback'], client_name: '  My <b>App</b>\u0007 ' }, KEY, NOW);
  assert.equal(ok.status, 201);
  const body = ok.body as { client_id: string; client_name: string; token_endpoint_auth_method: string };
  assert.equal(body.token_endpoint_auth_method, 'none');
  assert.equal(body.client_name, 'My bApp/b');
  assert.deepEqual(parseClient(body.client_id, KEY), { uris: [CLAUDE, 'http://127.0.0.1/callback'], name: 'My bApp/b' });
  assert.equal(parseClient(body.client_id, OTHER_KEY), null);
  assert.equal(parseClient(sign('request', KEY, { v: 1, uris: [CLAUDE], name: 'x' }), KEY), null, 'a token for another purpose');
  assert.equal(registerClient({ redirect_uris: [CLAUDE], client_name: 5 }, KEY, NOW).status, 201);
  for (const bad of [null, {}, { redirect_uris: [] }, { redirect_uris: 'x' }, { redirect_uris: ['http://evil.example/cb'] }, { redirect_uris: [CLAUDE, 'javascript:1'] }, { redirect_uris: Array(6).fill(CLAUDE) }]) {
    assert.equal(registerClient(bad, KEY, NOW).status, 400, JSON.stringify(bad));
  }
});

const goodQuery = (clientId: string, over: Record<string, string | undefined> = {}) => ({
  client_id: clientId, response_type: 'code', redirect_uri: CLAUDE, state: 'abc', code_challenge: CHALLENGE, code_challenge_method: 'S256',
  scope: 'openid email', resource: `${BASE}/mcp`, ...over,
});

test('authorize asks for consent, and refuses anything off', () => {
  const id = register([CLAUDE], 'Claude');
  const r = startAuthorize(goodQuery(id), KEY, NOW);
  assert.ok('consent' in r);
  assert.equal((r as { consent: { clientName: string } }).consent.clientName, 'Claude');
  for (const change of [
    { client_id: 'nonsense' }, { client_id: sign('client', OTHER_KEY, { v: 1, uris: [CLAUDE], name: 'x' }) },
    { redirect_uri: 'https://evil.example/cb' }, { redirect_uri: undefined }, { response_type: 'token' },
    { code_challenge: undefined }, { code_challenge: 'short' }, { code_challenge_method: 'plain' }, { code_challenge_method: undefined },
    { state: 's'.repeat(501) },
  ]) {
    assert.ok('error' in startAuthorize(goodQuery(id, change), KEY, NOW), JSON.stringify(change));
  }
});

const NONCE = newNonce();
// the cookies a browser holding this sign-in's nonce sends
const jarFor = (nonce: string) => ({ [cookieName(hashNonce(nonce))]: nonce });
const JAR = jarFor(NONCE);
const consent = (id: string, over = {}, nonce = NONCE) => (startAuthorize(goodQuery(id, over), KEY, NOW, nonce) as { consent: { request: string } }).consent.request;

test('consent: allow goes to Cognito with our callback and the client\'s PKCE challenge, never the resource', () => {
  const request = consent(register([CLAUDE]));
  const r = answerConsent(new URLSearchParams({ request, decision: 'allow' }), KEY, COGNITO, JAR, NOW + 1000) as { location: string };
  const url = new URL(r.location);
  assert.equal(`${url.origin}${url.pathname}`, 'https://login.example/oauth2/authorize');
  assert.equal(url.searchParams.get('client_id'), 'cognito-client');
  assert.equal(url.searchParams.get('redirect_uri'), `${BASE}/callback`);
  assert.equal(url.searchParams.get('code_challenge'), CHALLENGE);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('resource'), null);
  assert.equal(url.searchParams.get('scope'), 'openid email');
  // the state is ours, signed, and holds the client's address and state and the browser binding
  const state = verify('state', KEY, url.searchParams.get('state'));
  assert.equal(state?.ru, CLAUDE);
  assert.equal(state?.st, 'abc');
  assert.equal(state?.nh, hashNonce(NONCE));
});

test('consent: deny goes back to the client with access_denied and its state', () => {
  const request = consent(register([CLAUDE]));
  const r = answerConsent(new URLSearchParams({ request, decision: 'deny' }), KEY, COGNITO, JAR, NOW) as { location: string };
  const url = new URL(r.location);
  assert.equal(`${url.origin}${url.pathname}`, CLAUDE);
  assert.equal(url.searchParams.get('error'), 'access_denied');
  assert.equal(url.searchParams.get('state'), 'abc');
  // anything but "allow" is a no
  const other = answerConsent(new URLSearchParams({ request }), KEY, COGNITO, JAR, NOW) as { location: string };
  assert.equal(new URL(other.location).searchParams.get('error'), 'access_denied');
});

test('consent: forged, other-purpose and expired requests are refused', () => {
  const request = consent(register([CLAUDE]));
  const form = (r: string) => new URLSearchParams({ request: r, decision: 'allow' });
  const nh = hashNonce(NONCE);
  assert.ok('error' in answerConsent(form(request), KEY, COGNITO, JAR, NOW + 16 * 60_000), 'expired');
  assert.ok('error' in answerConsent(form(request), OTHER_KEY, COGNITO, JAR, NOW), 'wrong key');
  assert.ok('error' in answerConsent(form(sign('state', KEY, { ru: CLAUDE, cc: CHALLENGE, nh, exp: NOW / 1000 + 60 })), KEY, COGNITO, JAR, NOW), 'another purpose');
  assert.ok('error' in answerConsent(form(sign('request', KEY, { ru: 'javascript:alert(1)', cc: CHALLENGE, nh, exp: NOW / 1000 + 60 })), KEY, COGNITO, JAR, NOW), 'unsafe address inside a valid signature');
  assert.ok('error' in answerConsent(new URLSearchParams({ decision: 'allow' }), KEY, COGNITO, JAR, NOW), 'no request');
});

test('consent is tied to the browser that saw the page: no cookie, or another one, is refused', () => {
  const request = consent(register([CLAUDE]));
  const form = new URLSearchParams({ request, decision: 'allow' });
  assert.ok('location' in answerConsent(form, KEY, COGNITO, JAR, NOW));
  assert.ok('error' in answerConsent(form, KEY, COGNITO, {}, NOW), 'no cookie: someone else\'s form posted from another site');
  assert.ok('error' in answerConsent(form, KEY, COGNITO, { [cookieName(hashNonce(NONCE))]: '' }, NOW));
  assert.ok('error' in answerConsent(form, KEY, COGNITO, jarFor(newNonce()), NOW), 'another browser');
  // a request made without a binding at all can't be used either
  const unbound = sign('request', KEY, { n: 'x', ru: CLAUDE, st: null, cc: CHALLENGE, exp: NOW / 1000 + 60 });
  assert.ok('error' in answerConsent(new URLSearchParams({ request: unbound, decision: 'allow' }), KEY, COGNITO, JAR, NOW));
  assert.equal(bindingOk(NONCE, hashNonce(NONCE)), true);
  assert.equal(bindingOk(NONCE, undefined), false);
  assert.equal(bindingOk(undefined, hashNonce(NONCE)), false);
});

const stateFor = (over: Record<string, unknown> = {}) => sign('state', KEY, { ru: CLAUDE, st: 'xyz', nh: hashNonce(NONCE), exp: NOW / 1000 + 60, ...over });

test('the way back: Cognito\'s code goes to the client\'s address with the client\'s own state', () => {
  const state = stateFor({ ru: 'http://127.0.0.1:5000/callback' });
  const ok = finishSignIn({ code: 'abc-123', state }, KEY, JAR, NOW) as { location: string };
  const url = new URL(ok.location);
  assert.equal(`${url.origin}${url.pathname}`, 'http://127.0.0.1:5000/callback');
  assert.equal(url.searchParams.get('code'), 'abc-123');
  assert.equal(url.searchParams.get('state'), 'xyz');
  const denied = finishSignIn({ error: 'access_denied', error_description: '<script>', state }, KEY, JAR, NOW) as { location: string };
  assert.equal(new URL(denied.location).searchParams.get('error'), 'access_denied');
  assert.equal(new URL(denied.location).searchParams.get('error_description'), null);
  assert.equal(new URL((finishSignIn({ error: 'weird value!', state }, KEY, JAR, NOW) as { location: string }).location).searchParams.get('error'), 'access_denied');
  const appScheme = finishSignIn({ code: 'c', state: stateFor({ ru: 'cursor://anysphere.cursor-retrieval/oauth/cb', st: null }) }, KEY, JAR, NOW) as { location: string };
  assert.ok(appScheme.location.startsWith('cursor://anysphere.cursor-retrieval/oauth/cb?code=c'));
  assert.ok(!appScheme.location.includes('state='), 'no state when the client sent none');
});

test('the way back refuses a forged, expired, unsafe or someone else\'s state', () => {
  assert.ok('error' in finishSignIn({ code: 'c', state: sign('state', OTHER_KEY, { ru: CLAUDE, st: 's', nh: hashNonce(NONCE), exp: NOW / 1000 + 60 }) }, KEY, JAR, NOW));
  assert.ok('error' in finishSignIn({ code: 'c', state: sign('request', KEY, { ru: CLAUDE, st: 's', nh: hashNonce(NONCE), exp: NOW / 1000 + 60 }) }, KEY, JAR, NOW));
  assert.ok('error' in finishSignIn({ code: 'c', state: stateFor() }, KEY, JAR, NOW + 16 * 60_000));
  assert.ok('error' in finishSignIn({ code: 'c', state: stateFor({ ru: 'javascript:alert(1)' }) }, KEY, JAR, NOW));
  assert.ok('error' in finishSignIn({ code: 'c' }, KEY, JAR, NOW));
  // the attack this blocks: a link made by someone else, opened in the victim's browser
  assert.ok('error' in finishSignIn({ code: 'victims-code', state: stateFor() }, KEY, {}, NOW), 'no cookie');
  assert.ok('error' in finishSignIn({ code: 'victims-code', state: stateFor() }, KEY, jarFor(newNonce()), NOW), 'another browser\'s cookie');
  assert.ok('error' in finishSignIn({ code: 'victims-code', state: stateFor({ nh: undefined }) }, KEY, JAR, NOW), 'a state without a binding');
  // a code with odd characters is not passed on
  const odd = finishSignIn({ code: 'a&b=c', state: stateFor() }, KEY, JAR, NOW) as { location: string };
  assert.equal(new URL(odd.location).searchParams.get('code'), null);
});

test('token requests are rebuilt for Cognito: our callback, the verifier, our client, no resource', () => {
  const id = register([CLAUDE]);
  const code = new URLSearchParams({ grant_type: 'authorization_code', client_id: id, code: 'c', redirect_uri: CLAUDE, code_verifier: VERIFIER, resource: `${BASE}/mcp`, evil: 'x' });
  const r = tokenRequest(code, KEY, COGNITO) as { form: URLSearchParams };
  assert.deepEqual(Object.fromEntries(r.form), { client_id: 'cognito-client', grant_type: 'authorization_code', code: 'c', redirect_uri: `${BASE}/callback`, code_verifier: VERIFIER });
  const base = { grant_type: 'authorization_code', client_id: id, code: 'c', redirect_uri: CLAUDE, code_verifier: VERIFIER };
  for (const change of [{ client_id: 'nonsense' }, { client_id: sign('client', OTHER_KEY, { v: 1, uris: [CLAUDE], name: 'x' }) }, { redirect_uri: 'https://evil.example/cb' }, { redirect_uri: '' }, { code_verifier: '' }, { code_verifier: 'short' }, { code: '' }, { grant_type: 'client_credentials' }, { grant_type: 'password' }]) {
    assert.ok('error' in tokenRequest(new URLSearchParams({ ...base, ...change }), KEY, COGNITO), JSON.stringify(change));
  }
});

test('refresh tokens given to clients are sealed, and only this server can redeem them', () => {
  const id = register([CLAUDE]);
  const otherId = register([CLAUDE], 'Another');
  const sealed = sealRefreshToken('cognito-refresh-token', KEY, id);
  assert.ok(!sealed.includes('cognito-refresh-token'));
  assert.notEqual(sealed, sealRefreshToken('cognito-refresh-token', KEY, id), 'a new random value each time');
  assert.equal(openRefreshToken(sealed, KEY, id), 'cognito-refresh-token');
  assert.equal(openRefreshToken(sealed, KEY, otherId), null, 'another client\'s');
  assert.equal(openRefreshToken(sealed, OTHER_KEY, id), null, 'another key');
  assert.equal(openRefreshToken(`${sealed.slice(0, -3)}AAA`, KEY, id), null, 'damaged');
  for (const bad of [undefined, '', 'cognito-refresh-token', 'v1.', 'v1.AAAA', 5]) assert.equal(openRefreshToken(bad, KEY, id), null, String(bad));

  const ok = tokenRequest(new URLSearchParams({ grant_type: 'refresh_token', client_id: id, refresh_token: sealed, resource: 'x' }), KEY, COGNITO) as { form: URLSearchParams };
  assert.deepEqual(Object.fromEntries(ok.form), { client_id: 'cognito-client', grant_type: 'refresh_token', refresh_token: 'cognito-refresh-token' });
  // a raw Cognito token, or one sealed for another client, is not redeemed: the client must sign in again
  for (const token of ['cognito-refresh-token', sealRefreshToken('t', KEY, otherId), '']) {
    const r = tokenRequest(new URLSearchParams({ grant_type: 'refresh_token', client_id: id, refresh_token: token }), KEY, COGNITO) as { error: string; code: string };
    assert.equal(r.code, 'invalid_grant');
  }
  assert.ok('error' in tokenRequest(new URLSearchParams({ grant_type: 'refresh_token', client_id: id }), KEY, COGNITO));
});

test('what a client gets from the token endpoint: no ID token, a sealed refresh token, never a success we can\'t read', () => {
  const id = register([CLAUDE]);
  const body = JSON.stringify({ access_token: 'a', id_token: 'SECRET.ID.TOKEN', refresh_token: 'raw-refresh', expires_in: 3600, token_type: 'Bearer' });
  const r = clientTokenAnswer(200, body, KEY, id);
  assert.equal(r.status, 200);
  const out = JSON.parse(r.body);
  assert.deepEqual(Object.keys(out).sort(), ['access_token', 'expires_in', 'refresh_token', 'token_type']);
  assert.ok(!r.body.includes('SECRET') && !r.body.includes('raw-refresh'));
  assert.equal(openRefreshToken(out.refresh_token, KEY, id), 'raw-refresh');
  // a refresh answer without a new refresh token stays without one
  assert.equal(JSON.parse(clientTokenAnswer(200, JSON.stringify({ access_token: 'a', id_token: 'x' }), KEY, id).body).refresh_token, undefined);
  assert.deepEqual(clientTokenAnswer(400, '{"error":"invalid_grant"}', KEY, id), { status: 400, body: '{"error":"invalid_grant"}' });
  assert.equal(clientTokenAnswer(200, 'not json at all id_token', KEY, id).status, 502);
});

test('a port-less loopback client may use any port in the whole flow', () => {
  const id = register(['http://127.0.0.1/callback']);
  const query = goodQuery(id, { redirect_uri: 'http://127.0.0.1:61234/callback' });
  const c = startAuthorize(query, KEY, NOW, NONCE) as { consent: { request: string } };
  assert.ok('consent' in c);
  const go = answerConsent(new URLSearchParams({ request: c.consent.request, decision: 'allow' }), KEY, COGNITO, JAR, NOW) as { location: string };
  const state = new URL(go.location).searchParams.get('state')!;
  const back = finishSignIn({ code: 'k', state }, KEY, JAR, NOW) as { location: string };
  assert.ok(back.location.startsWith('http://127.0.0.1:61234/callback?code=k'));
  assert.ok('form' in tokenRequest(new URLSearchParams({ grant_type: 'authorization_code', client_id: id, code: 'k', redirect_uri: 'http://127.0.0.1:61234/callback', code_verifier: VERIFIER }), KEY, COGNITO));
});

test('the consent page names the app and where it goes, and escapes everything', () => {
  const html = consentPage('<img src=x onerror=alert(1)>', 'https://app.example/cb?x="y"', 'tok"en');
  assert.ok(!html.includes('<img'), 'the name is escaped');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('app.example'));
  assert.ok(html.includes('value="tok&quot;en"'));
  assert.ok(!/<script/i.test(html));
  assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  assert.equal(describeTarget('https://app.example/cb'), 'app.example');
  assert.equal(describeTarget('http://127.0.0.1:5/cb'), 'an app on this computer');
  assert.equal(describeTarget('cursor://x/y'), 'the "cursor" app on this device');
  assert.equal(withParams('https://x.example/cb?a=1', { code: 'c', state: null, e: undefined }), 'https://x.example/cb?a=1&code=c');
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
  assert.ok(names.includes('add_attachment') && names.includes('get_attachment'));
});

// --- the HTTP side, with a pretend API Gateway event
process.env.MCP_BASE = BASE;
process.env.MCP_CLIENT_ID = COGNITO.clientId;
process.env.COGNITO_BASE = COGNITO.base;
process.env.USER_POOL_ID = 'eu-west-1_TESTPOOL1';
const ev = (method: string, path: string, extra: Record<string, unknown> = {}) =>
  ({ rawPath: path, requestContext: { http: { method } }, headers: {}, isBase64Encoded: false, ...extra }) as never;
const call = async (e: never) => {
  const { route } = await import('../lambda/mcp/http.js');
  return (await route(e, async () => KEY)) as { statusCode: number; headers?: Record<string, string>; body?: string };
};

test('discovery answers over HTTP', async () => {
  const prm = await call(ev('GET', '/.well-known/oauth-protected-resource'));
  assert.equal(prm.statusCode, 200);
  assert.equal(JSON.parse(prm.body!).resource, `${BASE}/mcp`);
  assert.equal((await call(ev('GET', '/.well-known/oauth-protected-resource/mcp'))).statusCode, 200);
  assert.equal(JSON.parse((await call(ev('GET', '/.well-known/oauth-authorization-server'))).body!).issuer, BASE);
});

const cookieOf = (r: { cookies?: string[] }) => r.cookies?.find((c) => c.startsWith('__Host-mcp_tx_'));

test('the whole sign-in over HTTP, bound to the browser by a cookie', async () => {
  const reg = await call(ev('POST', '/register', { body: JSON.stringify({ redirect_uris: [CLAUDE], client_name: 'Test App' }) }));
  assert.equal(reg.statusCode, 201);
  const clientId = JSON.parse(reg.body!).client_id as string;
  assert.equal((await call(ev('POST', '/register', { body: '{not json' }))).statusCode, 400);
  assert.equal((await call(ev('POST', '/register', { body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'] }) }))).statusCode, 400);

  const page = await call(ev('GET', '/authorize', { queryStringParameters: goodQuery(clientId) }));
  assert.equal(page.statusCode, 200);
  assert.match(page.headers!['content-type'], /text\/html/);
  assert.equal(page.headers!['x-frame-options'], 'DENY');
  assert.match(page.headers!['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(page.headers!['content-security-policy'], /default-src 'none'/);
  assert.doesNotMatch(page.headers!['content-security-policy'], /form-action/, 'it would block the redirects after the form');
  assert.ok(page.body!.includes('Test App'));
  const request = /name="request" value="([^"]+)"/.exec(page.body!)![1];
  const set = cookieOf(page as never)!;
  assert.ok(set, 'the page sets the binding cookie');
  for (const attr of ['Secure', 'HttpOnly', 'Path=/', 'SameSite=Lax', 'Max-Age=900']) assert.ok(set.includes(attr), attr);
  const mine = set.split(';')[0]; // what this browser sends back
  const wrong = `${mine.split('=')[0]}=${'x'.repeat(43)}`; // this sign-in's cookie name, someone else's nonce

  assert.equal((await call(ev('GET', '/authorize', { queryStringParameters: goodQuery(clientId, { redirect_uri: 'https://evil.example/cb' }) }))).statusCode, 400);

  const consentBody = new URLSearchParams({ request, decision: 'allow' }).toString();
  // someone else's form posted from another site: no cookie
  assert.equal((await call(ev('POST', '/authorize/consent', { body: consentBody }))).statusCode, 400, 'no cookie');
  assert.equal((await call(ev('POST', '/authorize/consent', { body: consentBody, cookies: [wrong] }))).statusCode, 400, 'another browser');
  assert.equal((await call(ev('POST', '/authorize/consent', { body: consentBody, cookies: [mine], headers: { 'sec-fetch-site': 'cross-site' } }))).statusCode, 400, 'posted from another site');

  const go = await call(ev('POST', '/authorize/consent', { body: consentBody, cookies: [mine], headers: { 'sec-fetch-site': 'same-origin' } }));
  assert.equal(go.statusCode, 302);
  assert.match(cookieOf(go as never)!, /Max-Age=900/, 'the cookie is issued again when sign-in starts');
  assert.equal(cookieOf(go as never)!.split(';')[0], mine, 'with the same nonce');
  const to = new URL(go.headers!.location);
  assert.equal(`${to.origin}${to.pathname}`, 'https://login.example/oauth2/authorize');
  assert.equal(to.searchParams.get('redirect_uri'), `${BASE}/callback`);
  const state = to.searchParams.get('state')!;

  // a victim who opens that Cognito link in a browser that never saw the page gets nothing
  assert.equal((await call(ev('GET', '/callback', { queryStringParameters: { code: 'victims-code', state } }))).statusCode, 400);
  assert.equal((await call(ev('GET', '/callback', { queryStringParameters: { code: 'victims-code', state }, cookies: [wrong] }))).statusCode, 400);

  const back = await call(ev('GET', '/callback', { queryStringParameters: { code: 'c1', state }, cookies: [mine] }));
  assert.equal(back.statusCode, 302);
  assert.ok(back.headers!.location.startsWith(`${CLAUDE}?code=c1`));
  assert.match(cookieOf(back as never)!, /Max-Age=0/, 'the cookie is cleared');
  assert.equal((await call(ev('GET', '/callback', { queryStringParameters: { code: 'c1', state: 'forged' }, cookies: [mine] }))).statusCode, 400);

  assert.equal((await call(ev('POST', '/token', { body: 'grant_type=client_credentials&client_id=' + clientId }))).statusCode, 400);
  assert.equal((await call(ev('POST', '/token', { body: 'grant_type=authorization_code&client_id=forged&code=c&redirect_uri=x&code_verifier=y' }))).statusCode, 400);
  assert.equal((await call(ev('GET', '/authorize/consent'))).statusCode, 404, 'consent is POST only');
});

test('two sign-ins in one browser do not disturb each other', async () => {
  const clientId = register([CLAUDE]);
  const open = async (state: string) => {
    const page = await call(ev('GET', '/authorize', { queryStringParameters: goodQuery(clientId, { state }) }));
    return { request: /name="request" value="([^"]+)"/.exec(page.body!)![1], cookie: cookieOf(page as never)!.split(';')[0] };
  };
  const a = await open('flow-a');
  const b = await open('flow-b'); // opened second, in the same browser
  assert.notEqual(a.cookie.split('=')[0], b.cookie.split('=')[0], 'one cookie per sign-in');
  const jar = [a.cookie, b.cookie];
  for (const [flow, other] of [[a, 'flow-a'], [b, 'flow-b']] as const) {
    const go = await call(ev('POST', '/authorize/consent', { body: new URLSearchParams({ request: flow.request, decision: 'allow' }).toString(), cookies: jar }));
    assert.equal(go.statusCode, 302, other);
    const state = new URL(go.headers!.location).searchParams.get('state')!;
    const back = await call(ev('GET', '/callback', { queryStringParameters: { code: 'c', state }, cookies: jar }));
    assert.equal(back.statusCode, 302, other);
    assert.equal(new URL(back.headers!.location).searchParams.get('state'), other);
    assert.ok(cookieOf(back as never)!.startsWith(flow.cookie.split('=')[0] + '='), 'only this sign-in\'s cookie is cleared');
  }
});

test('cancel needs the cookie too, and clears it', async () => {
  const clientId = register([CLAUDE]);
  const page = await call(ev('GET', '/authorize', { queryStringParameters: goodQuery(clientId) }));
  const request = /name="request" value="([^"]+)"/.exec(page.body!)![1];
  const mine = cookieOf(page as never)!.split(';')[0];
  const body = new URLSearchParams({ request, decision: 'deny' }).toString();
  assert.equal((await call(ev('POST', '/authorize/consent', { body }))).statusCode, 400);
  const r = await call(ev('POST', '/authorize/consent', { body, cookies: [mine] }));
  assert.equal(r.statusCode, 302);
  assert.equal(new URL(r.headers!.location).searchParams.get('error'), 'access_denied');
  assert.match(cookieOf(r as never)!, /Max-Age=0/);
});

test('a batch is capped and answered one message after another', async () => {
  const order: string[] = [];
  const slow: Backend = {
    tools: [{ name: 't', description: 'x', inputSchema: { type: 'object' } }],
    callTool: async (_n, a) => {
      order.push(`start ${a.i}`);
      await new Promise((r) => setTimeout(r, 5));
      order.push(`end ${a.i}`);
      return { content: [{ type: 'text', text: String(a.i) }] };
    },
  };
  const msgs = (n: number) => Array.from({ length: n }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 't', arguments: { i } } }));
  const ok = (await handleBatch(msgs(3), slow, 'x')) as { replies: unknown[] };
  assert.equal(ok.replies.length, 3);
  assert.deepEqual(order, ['start 0', 'end 0', 'start 1', 'end 1', 'start 2', 'end 2'], 'never two at once');
  assert.deepEqual(await handleBatch(msgs(MAX_BATCH + 1), slow, 'x'), { tooMany: true });
  assert.equal(((await handleBatch(msgs(MAX_BATCH), slow, 'x')) as { replies: unknown[] }).replies.length, MAX_BATCH);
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
