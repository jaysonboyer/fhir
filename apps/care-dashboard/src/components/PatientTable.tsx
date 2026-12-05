"use client";

import Link from "next/link";
import { type Ref, useDeferredValue, useEffect, useRef, useState } from "react";
import type { PatientRow } from "@/lib/queries";

type SortKey = "name" | "age" | "riskScore";

// React 19: ref is an ordinary prop on function components. No forwardRef wrapper.
function SearchInput({
  ref,
  value,
  onChange,
}: {
  ref: Ref<HTMLInputElement>;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <input
      ref={ref}
      type="search"
      placeholder="Search name or city   ( / )"
      aria-label="Search patients"
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

// useDeferredValue: the input updates on every keystroke at full priority; the filtered table re-renders with
// a deferred copy of the query, at lower priority, so typing never waits on the table. While the two differ
// the table is dimmed.
export function PatientTable({ patients }: { patients: PatientRow[] }) {
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const [sort, setSort] = useState<SortKey>("riskScore");
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && document.activeElement !== input.current) {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const needle = deferredSearch.toLowerCase();
  const rows = patients
    .filter((p) => !needle || p.name.toLowerCase().includes(needle) || p.city?.toLowerCase().includes(needle))
    .sort((a, b) => (sort === "name" ? a.name.localeCompare(b.name) : (b[sort] ?? -1) - (a[sort] ?? -1)));

  const header = (key: SortKey, label: string) => (
    <th aria-sort={sort === key ? (key === "name" ? "ascending" : "descending") : "none"}>
      <button type="button" className="link" onClick={() => setSort(key)}>
        {label}
        {sort === key ? (key === "name" ? " ▲" : " ▼") : ""}
      </button>
    </th>
  );

  return (
    <section className="card">
      <header className="row">
        <SearchInput ref={input} value={search} onChange={setSearch} />
        <span className="muted small">
          {rows.length} of {patients.length} patients
        </span>
      </header>
      <table style={{ opacity: search !== deferredSearch ? 0.6 : 1 }}>
        <thead>
          <tr>
            {header("name", "Name")}
            <th>Sex</th>
            {header("age", "Age")}
            <th>City</th>
            {header("riskScore", "Risk score")}
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.id}>
              <td>
                <Link href={`/patients/${p.id}`}>{p.name}</Link>
                {p.deceased && <span className="muted small"> (deceased)</span>}
              </td>
              <td>{p.gender}</td>
              <td>{p.age}</td>
              <td>{p.city}</td>
              <td>{p.riskScore ?? "–"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
