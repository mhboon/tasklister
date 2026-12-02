import { AdminGetUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import type { Ctx, Role } from '../shared/types';

/** Role from the Cognito groups in the token, the same rule the app's API uses. */
export function roleFromGroups(groups: unknown): Role {
  const g = Array.isArray(groups) ? groups : [];
  return g.includes('Admins') ? 'ADMIN' : g.includes('Users') ? 'USER' : 'GUEST';
}

export function bearerToken(header: string | undefined): string | null {
  const m = header ? /^Bearer\s+([\w.~+/=-]+)$/i.exec(header.trim()) : null;
  return m ? m[1] : null;
}

const cognito = new CognitoIdentityProviderClient({});
let verifier: ReturnType<typeof CognitoJwtVerifier.create> | undefined;

const cache = new Map<string, { ctx: Ctx; until: number }>();

/**
 * Who this access token is for, or null. The token must be a valid access token that Cognito
 * issued to the MCP client (not the web app's), and the account must still be enabled.
 */
export async function ctxFromToken(token: string): Promise<Ctx | null> {
  const userPoolId = process.env.USER_POOL_ID;
  const clientId = process.env.MCP_CLIENT_ID;
  if (!userPoolId || !clientId) throw new Error('Missing USER_POOL_ID or MCP_CLIENT_ID');
  verifier ??= CognitoJwtVerifier.create({ userPoolId, tokenUse: 'access', clientId });
  let claims;
  try {
    claims = await verifier.verify(token);
  } catch {
    return null;
  }
  const hit = cache.get(claims.sub);
  if (hit && hit.until > Date.now() && hit.ctx.role === roleFromGroups(claims['cognito:groups'])) return hit.ctx;

  // The access token has no e-mail address: look the account up (this also catches disabled accounts).
  let email: string | undefined;
  try {
    const u = await cognito.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: String(claims.username) }));
    if (u.Enabled === false) return null;
    email = u.UserAttributes?.find((a) => a.Name === 'email')?.Value;
  } catch {
    return null;
  }
  if (!email) return null;
  const role = roleFromGroups(claims['cognito:groups']);
  const ctx: Ctx = { userId: claims.sub, email: email.toLowerCase(), role, isAdmin: role === 'ADMIN' };
  cache.set(claims.sub, { ctx, until: Date.now() + 5 * 60_000 });
  return ctx;
}
