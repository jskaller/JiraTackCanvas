import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { kvsGetSecret, kvsSetSecretIfAbsent } from './kvs.js';

const SECRET_KEY = 'sessionSigningSecret';
const ALGORITHM = 'HS256';

let secretPromise = null;

async function loadOrCreateSecret() {
  // The HS256 signing key lives in Forge's dedicated secret store, not as a
  // plain KVS value a storage dump would expose (S1-06). No fallback to the
  // old plain key: the session is re-exchanged on next contact.
  const existing = await kvsGetSecret(SECRET_KEY);
  if (existing) return existing;

  const secret = crypto.randomBytes(32).toString('hex');
  try {
    // Conditional create: two cold-starting instances cannot each mint a secret
    // and orphan each other's JWTs. Uses keyPolicy, which is the API's real CAS;
    // the previous `{ version: { type: 'must_be_missing' } }` option was ignored.
    await kvsSetSecretIfAbsent(SECRET_KEY, secret);
    return secret;
  } catch (e) {
    const winner = await kvsGetSecret(SECRET_KEY);
    if (winner) return winner;
    throw e;
  }
}

export async function getSigningSecret() {
  if (!secretPromise) {
    secretPromise = loadOrCreateSecret().catch((e) => {
      secretPromise = null;
      throw e;
    });
  }
  return secretPromise;
}

export async function generateSessionJwt(payload) {
  const secret = await getSigningSecret();
  return jwt.sign(payload, secret, { algorithm: ALGORITHM });
}

export async function verifySessionJwt(token) {
  const secret = await getSigningSecret();
  return jwt.verify(token, secret, { algorithms: [ALGORITHM] });
}
