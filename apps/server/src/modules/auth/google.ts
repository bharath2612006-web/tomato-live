import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from 'jose';
import { config } from '../../config';
import { one, withTx } from '../../db/pool';
import { AppError, conflict } from '../../lib/errors';
import { audit } from '../../lib/outbox';
import { verifyPassword, type Actor } from './auth';

type Account = Actor & { name: string; email: string | null };
type GoogleUser = { sub: string; email: string; name: string };

// Google rotates its signing keys. jose caches them and fetches again when it meets an unknown key id.
let keys: { url: string; get: ReturnType<typeof createRemoteJWKSet> } | undefined;
function googleKeys() {
  if (keys?.url !== config.GOOGLE_JWKS_URL) keys = { url: config.GOOGLE_JWKS_URL, get: createRemoteJWKSet(new URL(config.GOOGLE_JWKS_URL), { timeoutDuration: 5000 }) };
  return keys.get;
}

/** Proves the token was signed by Google, for this app, recently. Nothing in it is trusted before that. */
async function verifyIdToken(credential: string): Promise<GoogleUser> {
  const { payload } = await jwtVerify(credential, googleKeys(), {
    algorithms: ['RS256'], audience: config.GOOGLE_CLIENT_ID, issuer: ['https://accounts.google.com', 'accounts.google.com'],
    requiredClaims: ['sub', 'exp', 'email'], clockTolerance: 30,
  }).catch((err) => {
    // Our side of the check failed: the token was never judged, so do not call it invalid.
    const judged = err instanceof joseErrors.JOSEError && !(err instanceof joseErrors.JWKSTimeout) && err.code !== 'ERR_JOSE_GENERIC';
    if (judged) throw new AppError(401, 'INVALID_GOOGLE_TOKEN', 'Google sign-in failed. Try again.');
    throw new AppError(503, 'GOOGLE_UNAVAILABLE', 'Google sign-in is not reachable right now. Try again, or use your email and password.');
  });
  if (payload.email_verified !== true) throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Verify your email address with Google first.');
  const email = String(payload.email);
  return { sub: payload.sub!, email, name: String(payload.name ?? '').trim().slice(0, 100) || email.split('@')[0]! };
}

/**
 * Signs in with a Google ID token. A new person gets a customer account; other roles are never created here.
 *
 * An address that already has an account is linked only with that account's password. Anyone can register
 * an address they do not own, so signing in silently could put the real owner into an account that someone
 * else also holds the password to.
 */
export async function signInWithGoogle(credential: string, password?: string): Promise<{ user: Account; created: boolean }> {
  if (!config.GOOGLE_CLIENT_ID) throw new AppError(404, 'GOOGLE_SIGN_IN_DISABLED', 'Google sign-in is not set up on this server.');
  const g = await verifyIdToken(credential);
  const bySub = () => one<Account>(`select id, role, name, email from users where google_sub = $1`, [g.sub]);

  const known = await bySub();
  if (known) return { user: known, created: false };

  const created = await withTx(async (tx) => {
    // Two first sign-ins at once: the unique constraints let one insert through, the other finds its account below.
    const u = await one<Account>(`insert into users(role, email, name, google_sub) values ('CUSTOMER', $1, $2, $3) on conflict do nothing returning id, role, name, email`, [g.email, g.name, g.sub], tx);
    if (u) await tx.query(`insert into customers(id) values ($1)`, [u.id]);
    return u;
  });
  if (created) return { user: created, created: true };

  const raced = await bySub();
  if (raced) return { user: raced, created: false };
  return { user: await link(g, password), created: false };
}

async function link(g: GoogleUser, password?: string): Promise<Account> {
  const u = await one(`select id, role, name, email, password_hash, google_sub from users where email = $1`, [g.email]);
  if (!u) throw conflict('GOOGLE_ACCOUNT_MISMATCH', 'This account changed while you were signing in. Try again.');
  if (u.google_sub || !u.password_hash) throw conflict('GOOGLE_ACCOUNT_MISMATCH', 'This email address belongs to an account with a different sign-in.');
  if (password === undefined) throw conflict('PASSWORD_REQUIRED_TO_LINK', 'You already have an account with this email. Enter its password once to connect Google.', { email: u.email });
  if (!(await verifyPassword(u.password_hash, password))) throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
  await withTx(async (tx) => {
    const done = await tx.query(`update users set google_sub = $2 where id = $1 and google_sub is null`, [u.id, g.sub]);
    if (!done.rowCount) throw conflict('GOOGLE_ACCOUNT_MISMATCH', 'This email address belongs to an account with a different sign-in.');
    await audit(tx, { actorId: u.id, actorRole: u.role, action: 'google_linked', entity: 'user', entityId: u.id });
  });
  return { id: u.id, role: u.role, name: u.name, email: u.email };
}
