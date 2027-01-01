import { CognitoAuth, UserAlreadyAuthenticatedException, type JWT } from 'amazon-cognito-identity-js';
import { config } from './config';

const auth = new CognitoAuth({
  userPoolId: config.userPoolId,
  clientId: config.userPoolClientId,
});

export interface Session {
  idToken: JWT;
}

export type LoginResult =
  | { type: 'success'; session: Session }
  // An admin-issued temporary password: Cognito only lets it be used to
  // choose a real one, which also signs the user in.
  | { type: 'newPasswordRequired'; completeNewPassword: (newPassword: string) => Promise<Session> };

/** Email + password (USER_SRP_AUTH), the only sign-in flow. */
export async function login(email: string, password: string): Promise<LoginResult> {
  const username = email.trim().toLowerCase();
  let result;
  try {
    result = await auth.signIn({ username, password });
  } catch (err) {
    // A session is still stored, e.g. it couldn't be refreshed while offline.
    if (!(err instanceof UserAlreadyAuthenticatedException)) throw err;
    await auth.signOut();
    result = await auth.signIn({ username, password });
  }
  if (result.isSignedIn) return { type: 'success', session: await requireSession() };
  if (result.nextStep.signInStep !== 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED') {
    throw new Error('This account cannot sign in here. Ask an admin for a temporary password.');
  }
  return {
    type: 'newPasswordRequired',
    completeNewPassword: async (newPassword) => {
      const confirmed = await auth.confirmSignIn({ challengeResponse: newPassword });
      if (!confirmed.isSignedIn) throw new Error('Could not finish signing in.');
      return requireSession();
    },
  };
}

/** Changes the signed-in user's own password; Cognito checks the old one. */
export function changePassword(oldPassword: string, newPassword: string): Promise<void> {
  return auth.updatePassword({ oldPassword, newPassword });
}

/** Clears the stored session and revokes its refresh token. */
export function logout(): void {
  void auth.signOut();
}

/** The stored session, refreshed if it is about to expire. Null when signed out. */
export async function getCurrentSession(): Promise<Session | null> {
  const { tokens } = await auth.fetchAuthSession();
  return tokens?.idToken ? { idToken: tokens.idToken } : null;
}

/** Exchanges the refresh token now, even if the cached tokens look valid. */
export async function forceRefreshSession(): Promise<Session | null> {
  const { tokens } = await auth.fetchAuthSession({ forceRefresh: true });
  return tokens?.idToken ? { idToken: tokens.idToken } : null;
}

async function requireSession(): Promise<Session> {
  const session = await getCurrentSession();
  if (!session) throw new Error('Sign-in failed.');
  return session;
}

export interface AuthenticatedUser {
  email: string;
  idToken: string;
  role: 'ADMIN' | 'USER' | 'GUEST';
  isAdmin: boolean;
  /** Admins and users have a workspace of their own; guests only see shared lists. */
  canWork: boolean;
}

export function toAuthenticatedUser(session: Session): AuthenticatedUser {
  const token = session.idToken;
  const groups = (token.payload['cognito:groups'] as string[] | undefined) ?? [];
  const role = groups.includes('Admins') ? 'ADMIN' : groups.includes('Users') ? 'USER' : 'GUEST';
  return {
    email: token.payload['email'] as string,
    idToken: token.toString(),
    role,
    isAdmin: role === 'ADMIN',
    canWork: role !== 'GUEST',
  };
}
