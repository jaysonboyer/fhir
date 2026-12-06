import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Ticker } from "@/components/Ticker";
import { tableExists } from "@/lib/db";
import { getClinician } from "@/lib/session";
import "./globals.css";

export const metadata: Metadata = { title: "Care dashboard" };
export const dynamic = "force-dynamic"; // every page reads live data from Postgres

async function dataReady(): Promise<string | undefined> {
  try {
    return (await tableExists("fhir_resource")) ? undefined : "The fhir_resource table does not exist yet.";
  } catch (error) {
    return `Cannot reach Postgres on localhost:5433 (${(error as Error).message}).`;
  }
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const [problem, clinician] = await Promise.all([dataReady(), getClinician()]);
  return (
    <html lang="en">
      <body>
        <nav className="nav">
          <strong>Care dashboard</strong>
          <Link href="/">Population</Link>
          <Link href="/patients">Patients</Link>
          <Link href="/alerts">Alerts</Link>
          {clinician && (
            <form action="/auth/logout" method="post" className="signed-in">
              <span>{clinician.name}</span>
              <button type="submit">Sign out</button>
            </form>
          )}
        </nav>
        <div className="shell">
          <main>
            {problem ? (
              <section className="card">
                <h1>No data yet</h1>
                <p>{problem}</p>
                <p>This app reads what the kafka-pipeline app produces. In apps/kafka-pipeline:</p>
                <pre>
                  {
                    "pnpm up\npnpm generate\npnpm sink      # own tab\npnpm produce   # own tab\npnpm spark:lake && pnpm spark:risk   # optional, for risk scores"
                  }
                </pre>
              </section>
            ) : (
              children
            )}
          </main>
          <Ticker />
        </div>
      </body>
    </html>
  );
}
