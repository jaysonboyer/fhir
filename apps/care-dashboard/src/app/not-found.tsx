import Link from "next/link";

export default function NotFound() {
  return (
    <section className="card">
      <h1>Not found</h1>
      <p>
        No patient with that id. <Link href="/patients">Back to patients</Link>
      </p>
    </section>
  );
}
