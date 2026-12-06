import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { type Clinician, SESSION_COOKIE, SESSION_SECRET, unseal } from "./auth.ts";

// Who is signed in, read again wherever it matters (server actions, route handlers): the proxy's check is only
// an optimistic redirect, and a server action is a POST that can be sent from anywhere.
export async function getClinician(): Promise<Clinician | undefined> {
  const session = unseal<Clinician>((await cookies()).get(SESSION_COOKIE)?.value, SESSION_SECRET, "session");
  // Every audit row names this clinician, so a session without one counts as signed out.
  if (typeof session?.fhirUser !== "string" || typeof session.name !== "string") return undefined;
  return { fhirUser: session.fhirUser, name: session.name };
}

export async function requireClinician(): Promise<Clinician> {
  return (await getClinician()) ?? redirect("/auth/login");
}
