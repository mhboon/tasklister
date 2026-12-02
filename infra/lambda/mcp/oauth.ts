/**
 * The OAuth pieces the MCP server answers itself. Sign-in is done by Cognito; the server only sits
 * in front of it so that Claude's requests (which carry an RFC 8707 `resource` parameter and an
 * automatic client registration) work with a Cognito public client.
 */

/** Where Claude sends people back to after signing in. */
export const ALLOWED_REDIRECTS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
] as const;

export const isAllowedRedirect = (uri: unknown): uri is string =>
  typeof uri === 'string' && (ALLOWED_REDIRECTS as readonly string[]).includes(uri);

export const SCOPES = ['openid', 'email'];

/** RFC 9728. `resource` must equal the address as entered in Claude, path included. */
export function protectedResourceMetadata(base: string) {
  return {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: SCOPES,
    bearer_methods_supported: ['header'],
  };
}

/** RFC 8414. The endpoints are this server's own and forward to Cognito. */
export function authorizationServerMetadata(base: string) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: SCOPES,
  };
}

/**
 * Claude registers itself every time it connects. There is nothing to store: every client is
 * the same public client, as long as it only asks to come back to Claude.
 */
export function registerClient(
  body: unknown,
  clientId: string
): { status: 201; body: Record<string, unknown> } | { status: 400; body: Record<string, unknown> } {
  const uris = (body as { redirect_uris?: unknown } | null)?.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || !uris.every(isAllowedRedirect)) {
    return { status: 400, body: { error: 'invalid_redirect_uri', error_description: 'Only the Claude callback addresses are allowed.' } };
  }
  const name = (body as { client_name?: unknown }).client_name;
  return {
    status: 201,
    body: {
      client_id: clientId,
      client_name: typeof name === 'string' ? name.slice(0, 100) : 'Claude',
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
  };
}

/** The Cognito sign-in address for an authorize request, or an error message. */
export function authorizeLocation(
  cognitoBase: string,
  query: Record<string, string | undefined>,
  clientId: string
): { location: string } | { error: string } {
  if (query.client_id !== clientId) return { error: 'unknown client' };
  if (!isAllowedRedirect(query.redirect_uri)) return { error: 'redirect address not allowed' };
  if (query.response_type !== 'code') return { error: 'response_type must be code' };
  if (!query.code_challenge || query.code_challenge_method !== 'S256') return { error: 'PKCE with S256 is required' };
  const out = new URLSearchParams();
  for (const k of ['client_id', 'response_type', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope']) {
    const v = query[k];
    if (v !== undefined) out.set(k, v);
  }
  // `resource` and anything else Cognito doesn't know is dropped on purpose.
  return { location: `${cognitoBase}/oauth2/authorize?${out.toString()}` };
}

/** The form to forward to Cognito's token endpoint, or an error message. */
export function tokenForm(form: URLSearchParams, clientId: string): { form: URLSearchParams } | { error: string } {
  if (form.get('client_id') !== clientId) return { error: 'unknown client' };
  const grant = form.get('grant_type');
  const out = new URLSearchParams();
  out.set('client_id', clientId);
  if (grant === 'authorization_code') {
    const redirect = form.get('redirect_uri');
    const code = form.get('code');
    const verifier = form.get('code_verifier');
    if (!isAllowedRedirect(redirect) || !code || !verifier) return { error: 'invalid request' };
    out.set('grant_type', grant);
    out.set('code', code);
    out.set('redirect_uri', redirect);
    out.set('code_verifier', verifier);
  } else if (grant === 'refresh_token') {
    const token = form.get('refresh_token');
    if (!token) return { error: 'invalid request' };
    out.set('grant_type', grant);
    out.set('refresh_token', token);
  } else {
    return { error: 'unsupported grant type' };
  }
  return { form: out };
}
