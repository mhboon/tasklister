import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { bearerToken, ctxFromToken } from './auth';
import { authorizationServerMetadata, authorizeLocation, protectedResourceMetadata, registerClient, tokenForm } from './oauth';
import { handleMessage, type Backend } from './protocol';
import { runTool, TOOLS } from './tools';

const MAX_BODY = 100_000;
const json = (statusCode: number, body: unknown, headers: Record<string, string> = {}): APIGatewayProxyResultV2 => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  body: JSON.stringify(body),
});

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const base = env('MCP_BASE');
  const clientId = env('MCP_CLIENT_ID');
  const method = event.requestContext.http.method;
  const path = event.rawPath.replace(/\/+$/, '') || '/';
  const body = event.isBase64Encoded && event.body ? Buffer.from(event.body, 'base64').toString('utf8') : event.body ?? '';
  if (body.length > MAX_BODY) return json(413, { error: 'too large' });

  // --- discovery
  if (method === 'GET' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')) {
    return json(200, protectedResourceMetadata(base), { 'cache-control': 'public, max-age=300' });
  }
  if (method === 'GET' && path === '/.well-known/oauth-authorization-server') {
    return json(200, authorizationServerMetadata(base), { 'cache-control': 'public, max-age=300' });
  }

  // --- OAuth in front of Cognito
  if (method === 'POST' && path === '/register') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    const r = registerClient(parsed, clientId);
    return json(r.status, r.body);
  }
  if (method === 'GET' && path === '/authorize') {
    const r = authorizeLocation(env('COGNITO_BASE'), event.queryStringParameters ?? {}, clientId);
    return 'error' in r ? json(400, { error: 'invalid_request', error_description: r.error }) : { statusCode: 302, headers: { location: r.location, 'cache-control': 'no-store' } };
  }
  if (method === 'POST' && path === '/token') {
    const r = tokenForm(new URLSearchParams(body), clientId);
    if ('error' in r) return json(400, { error: 'invalid_request', error_description: r.error });
    const res = await fetch(`${env('COGNITO_BASE')}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: r.form,
    });
    // Tokens pass straight through and are never logged.
    return { statusCode: res.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache' }, body: await res.text() };
  }

  // --- the MCP endpoint
  if (path === '/mcp') {
    if (method !== 'POST') return { statusCode: 405, headers: { allow: 'POST' }, body: '' }; // stateless: no server-to-client stream
    const challenge = { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` };
    const token = bearerToken(event.headers.authorization);
    const ctx = token ? await ctxFromToken(token) : null;
    if (!ctx) return json(401, { error: 'unauthorized' }, challenge);

    let message: unknown;
    try {
      message = JSON.parse(body);
    } catch {
      return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const backend: Backend = { tools: TOOLS, callTool: (name, args) => runTool(ctx, name, args) };
    const messages = Array.isArray(message) ? message : [message];
    const replies = (await Promise.all(messages.map((m) => handleMessage(m, backend, 'tasklister')))).filter((r) => r !== null);
    if (replies.length === 0) return { statusCode: 202, body: '' }; // notifications only
    return json(200, Array.isArray(message) ? replies : replies[0]);
  }

  return json(404, { error: 'not found' });
}
