import { type NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, SESSION_SECRET, unseal } from "@/lib/auth";

// Signed out? Pages go to sign-in and come back; the API answers 401. This is Next's optimistic check:
// server actions and route handlers read the session again themselves (lib/session.ts).
export function proxy(request: NextRequest) {
  if (unseal(request.cookies.get(SESSION_COOKIE)?.value, SESSION_SECRET, "session")) return NextResponse.next();
  const { pathname, search } = request.nextUrl;
  if (pathname.startsWith("/api/")) return NextResponse.json({ error: "sign in" }, { status: 401 });
  const login = new URL("/auth/login", request.url);
  login.searchParams.set("returnTo", pathname + search);
  return NextResponse.redirect(login);
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico|auth/).*)"] };
