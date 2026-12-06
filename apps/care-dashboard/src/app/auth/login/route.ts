import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { CLIENT_ID, REDIRECT_URI, SESSION_SECRET, SMART_AUTH_URL, seal, TX_COOKIE } from "@/lib/auth";

// Start an OpenID Connect sign-in at smart-auth: discovery, then the authorization code flow with PKCE. What the
// callback must check (state, nonce, the PKCE verifier) rides in a short-lived signed cookie.

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const fhirBase = `${SMART_AUTH_URL}/fhir`;
  let authorizeAt: string;
  try {
    const config = await (await fetch(`${fhirBase}/.well-known/smart-configuration`)).json();
    authorizeAt = config.authorization_endpoint;
  } catch {
    return new Response(`Cannot reach smart-auth at ${SMART_AUTH_URL}. Start smart-auth, then reload.`, {
      status: 502,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  const random = () => randomBytes(16).toString("base64url");
  const tx = {
    state: random(),
    nonce: random(),
    verifier: randomBytes(32).toString("base64url"),
    returnTo: new URL(request.url).searchParams.get("returnTo") ?? "/",
  };
  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: "openid fhirUser",
    aud: fhirBase,
    state: tx.state,
    nonce: tx.nonce,
    code_challenge: createHash("sha256").update(tx.verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  const response = NextResponse.redirect(`${authorizeAt}?${params}`);
  response.cookies.set(TX_COOKIE, seal(tx, SESSION_SECRET, 600, "tx"), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/auth",
    maxAge: 600,
  });
  return response;
}
