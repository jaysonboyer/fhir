import { createHmac, createPublicKey, type JsonWebKey, timingSafeEqual, verify } from "node:crypto";

// Clinician sign-in through smart-auth with OpenID Connect. This file has no Next imports, so the proxy, the
// route handlers and the unit tests all share it.
//
// The dashboard is a confidential client: it exchanges the code on its server with a secret, checks the
// id_token's signature against smart-auth's published keys, and keeps who signed in in an HMAC-signed cookie.

export type Clinician = { fhirUser: string; name: string };

export const SMART_AUTH_URL = process.env.SMART_AUTH_URL ?? "http://localhost:3005";
export const CLIENT_ID = "care-dashboard";
export const REDIRECT_URI = "http://localhost:3006/auth/callback";
// shortcut: dev secrets in code; set DASHBOARD_CLIENT_SECRET and SESSION_SECRET in any shared deployment
export const CLIENT_SECRET = process.env.DASHBOARD_CLIENT_SECRET ?? "dev-dashboard-secret";
export const SESSION_SECRET = process.env.SESSION_SECRET ?? "dev-session-secret";
export const SESSION_COOKIE = "session";
export const TX_COOKIE = "auth_tx";
export const SESSION_TTL = 8 * 3600; // seconds: one shift

const json = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());

// Throws with the name of the check that failed. Only RS256 with a key smart-auth published is accepted, so a
// token with alg "none" or signed by anyone else never gets as far as its claims.
export function verifyIdToken(
  idToken: string,
  keys: JsonWebKey[],
  expect: { issuer: string; audience: string; nonce: string },
  now = Date.now(),
): Clinician {
  const [header, payload, signature] = idToken.split(".");
  if (!header || !payload || signature === undefined) throw new Error("id_token is not a JWT");
  const { alg, kid } = json(header);
  if (alg !== "RS256") throw new Error(`id_token alg ${alg} is not RS256`);
  const key = keys.find((k) => k.kid === kid);
  if (!key) throw new Error(`id_token kid ${kid} is not in the published keys`);
  const signed = verify(
    "sha256",
    Buffer.from(`${header}.${payload}`),
    createPublicKey({ key, format: "jwk" }),
    Buffer.from(signature, "base64url"),
  );
  if (!signed) throw new Error("id_token signature does not verify");
  const claims = json(payload);
  if (claims.iss !== expect.issuer) throw new Error(`id_token iss ${claims.iss} is not ${expect.issuer}`);
  if (claims.aud !== expect.audience) throw new Error(`id_token aud ${claims.aud} is not ${expect.audience}`);
  if (typeof claims.exp !== "number" || claims.exp <= now / 1000) throw new Error("id_token exp has passed");
  // The nonce ties this token to the sign-in this browser started, so a token captured elsewhere cannot be replayed.
  if (claims.nonce !== expect.nonce) throw new Error("id_token nonce does not match the sign-in");
  if (typeof claims.fhirUser !== "string" || typeof claims.name !== "string")
    throw new Error("id_token lacks fhirUser or name");
  return { fhirUser: claims.fhirUser, name: claims.name };
}

const mac = (data: string, secret: string) => createHmac("sha256", secret).update(data).digest("base64url");

// The purpose is part of the MAC, so a value sealed for one cookie (the short-lived sign-in "tx") can never be
// passed off as another (the session).
export type Purpose = "session" | "tx";

export function seal(value: object, secret: string, ttlSeconds: number, purpose: Purpose, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ ...value, exp: Math.floor(now / 1000) + ttlSeconds })).toString(
    "base64url",
  );
  return `${payload}.${mac(`${purpose}.${payload}`, secret)}`;
}

// Anything wrong with the cookie means "signed out", never an error page.
export function unseal<T>(
  sealed: string | undefined,
  secret: string,
  purpose: Purpose,
  now = Date.now(),
): T | undefined {
  const [payload, tag] = sealed?.split(".") ?? [];
  if (!payload || !tag) return undefined;
  const a = Buffer.from(tag);
  const b = Buffer.from(mac(`${purpose}.${payload}`, secret));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
  try {
    const value = json(payload);
    return typeof value.exp === "number" && value.exp > now / 1000 ? (value as T) : undefined;
  } catch {
    return undefined;
  }
}

// Only a path on this site. The check is on the URL as a browser resolves it, not on the string: "//host",
// "/\host" and "/<tab>/host" all look like paths but resolve to another origin.
export function safeReturnTo(raw: string | null, base: string): string {
  if (!raw?.startsWith("/")) return "/";
  const to = new URL(raw, base);
  return to.origin === new URL(base).origin ? to.pathname + to.search + to.hash : "/";
}
