import type { Metadata } from "next";
import { PatientTable } from "@/components/PatientTable";
import { listPatients } from "@/lib/queries";

export const metadata: Metadata = { title: "Patients · Care dashboard" };

// Server Component fetches; the Client Component filters and sorts in the browser. A few hundred patients fit
// comfortably in the page. At Aledade's scale (millions), search would move to the server, driven by the URL.
export default async function PatientsPage() {
  return (
    <>
      <h1>Patients</h1>
      <PatientTable patients={await listPatients()} />
    </>
  );
}
