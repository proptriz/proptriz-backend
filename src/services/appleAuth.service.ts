// Verifies "Sign in with Apple" identity tokens (JWTs signed by Apple).
//
// APPLE_CLIENT_ID lists the accepted audiences, comma-separated: the iOS app's
// bundle ID (e.g. com.proptriz.app) and, if web sign-in is added later, the
// Services ID. Apple's public keys are fetched from appleid.apple.com and cached.

import { createPublicKey, JsonWebKey, KeyObject } from "crypto";
import jwt from "jsonwebtoken";
import axios from "axios";

const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_KEYS_URL = "https://appleid.apple.com/auth/keys";
const KEY_CACHE_MS = 60 * 60 * 1000;

type AppleJwk = JsonWebKey & { kid: string };

let cachedKeys: { at: number; keys: AppleJwk[] } | null = null;

export function appleClientIds(): string[] {
  return (process.env.APPLE_CLIENT_ID || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

async function appleKeys(forceRefresh = false): Promise<AppleJwk[]> {
  if (!forceRefresh && cachedKeys && Date.now() - cachedKeys.at < KEY_CACHE_MS) {
    return cachedKeys.keys;
  }
  const res = await axios.get<{ keys: AppleJwk[] }>(APPLE_KEYS_URL, { timeout: 8000 });
  cachedKeys = { at: Date.now(), keys: res.data.keys };
  return cachedKeys.keys;
}

async function keyFor(kid: string): Promise<KeyObject> {
  let jwk = (await appleKeys()).find((k) => k.kid === kid);
  // Apple rotates keys; refresh once if the token names a key we don't have.
  if (!jwk) jwk = (await appleKeys(true)).find((k) => k.kid === kid);
  if (!jwk) throw new Error("Unknown Apple signing key");
  return createPublicKey({ key: jwk, format: "jwk" });
}

export interface AppleIdentity {
  sub: string;
  email: string | null;
  email_verified: boolean;
}

export class AppleTokenError extends Error {}

export async function verifyAppleIdentityToken(identityToken: string): Promise<AppleIdentity> {
  const audiences = appleClientIds();
  if (!audiences.length) throw new Error("APPLE_CLIENT_ID is not set");

  const decoded = jwt.decode(identityToken, { complete: true });
  const kid = decoded && typeof decoded === "object" ? decoded.header.kid : undefined;
  if (!kid) throw new AppleTokenError("Malformed Apple identity token");

  let payload: jwt.JwtPayload;
  try {
    const key = await keyFor(kid);
    payload = jwt.verify(identityToken, key, {
      algorithms: ["RS256"],
      issuer: APPLE_ISSUER,
      audience: audiences as [string, ...string[]],
    }) as jwt.JwtPayload;
  } catch (err) {
    if (err instanceof jwt.JsonWebTokenError || (err as Error)?.message === "Unknown Apple signing key") {
      throw new AppleTokenError((err as Error).message);
    }
    throw err;
  }

  if (!payload.sub) throw new AppleTokenError("Apple token has no subject");

  // Apple sends email_verified as a boolean or the string "true".
  const verified = payload.email_verified === true || payload.email_verified === "true";
  return {
    sub: payload.sub,
    email: typeof payload.email === "string" ? payload.email : null,
    email_verified: verified,
  };
}

/** Test hook: forget cached keys. */
export function _resetAppleKeyCache() {
  cachedKeys = null;
}
