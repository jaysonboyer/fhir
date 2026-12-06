import { type NextRequest, NextResponse } from "next/server";
import {
  CLIENT_ID,
  CLIENT_SECRET,
  REDIRECT_URI,
  SESSION_COOKIE,
  SESSION_SECRET,
  SESSION_TTL,
  SMART_AUTH_URL,
  safeReturnTo,
  seal,
  TX_COOKIE,
  unseal,
  verifyIdToken,
} from "@/lib/auth";

// smart-auth sends the browser back here with a code. The code is exchanged on this server, with the client
// secret and the PKCE verifier, and the id_token is checked before anyone counts as signed in.

export const dynamic = "force-dynamic";

type Tx = { state: string; nonce: string; verifier: string; returnTo: string };

const failed = (reason: string) =>
  new Response(`Sign-in failed: ${reason}\n\nTry again: /auth/login`, {
    status: 400,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });

export async function GET(request: NextRequest) {
  const url = request.nextUrl;
  const tx = unseal<Tx>(request.cookies.get(TX_COOKIE)?.value, SESSION_SECRET, "tx");
  if (!tx) return failed("the sign-in expired or was started in another browser");
  if (url.searchParams.get("state") !== tx.state)
    return failed("state does not match the sign-in this browser started");
  const error = url.searchParams.get("error");
  if (error) return failed(`${error} ${url.searchParams.get("error_description") ?? ""}`.trim());

  try {
    const config = await (await fetch(`${SMART_AUTH_URL}/fhir/.well-known/smart-configuration`)).json();
    const res = await fetch(config.token_endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: url.searchParams.get("code") ?? "",
        redirect_uri: REDIRECT_URI,
        code_verifier: tx.verifier,
      }),
    });
    const tokens = await res.json();
    if (!res.ok) return failed(`${tokens.error}: ${tokens.error_description}`);
    const { keys } = await (await fetch(config.jwks_uri)).json();
    const clinician = verifyIdToken(tokens.id_token, keys, {
      issuer: config.issuer,
      audience: CLIENT_ID,
      nonce: tx.nonce,
    });
    const response = NextResponse.redirect(new URL(safeReturnTo(tx.returnTo, url.href), url));
    response.cookies.set(SESSION_COOKIE, seal(clinician, SESSION_SECRET, SESSION_TTL, "session"), {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: SESSION_TTL,
    });
    response.cookies.set(TX_COOKIE, "", { path: "/auth", maxAge: 0 });
    return response;
  } catch (e) {
    return failed((e as Error).message);
  }
}
