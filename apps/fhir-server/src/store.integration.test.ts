import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { pgStore } from "./store.ts";

// Needs the demo stack up (Kafka, Postgres, the pg-sink consumer) and a replay done: `pnpm demo`.
const url = process.env.DATABASE_URL ?? "postgres://fhir:fhir@localhost:5433/fhir";

test("pgStore reads the replay and a publish reaches Postgres through pg-sink", async (t) => {
  const db = new pg.Pool({ connectionString: url });
  t.after(() => db.end());
  const [row] = (await db.query("select id from fhir_resource where type = 'Patient' order by id limit 1")).rows;
  assert.ok(row, "no Patient in fhir_resource: run the replay first");

  const store = pgStore(url);
  const patient = await store.read("Patient", row.id);
  assert.equal(patient?.id, row.id);
  const { total } = await store.search("Observation", { patient: row.id, count: 1, offset: 0 });
  assert.ok(total > 0);

  const versionId = String(Number(patient?.meta?.versionId ?? 1) + 1);
  await store.publish({ ...patient, resourceType: "Patient", id: row.id, meta: { ...patient?.meta, versionId } });
  const deadline = Date.now() + 10_000;
  let seen: string | undefined;
  while (Date.now() < deadline && seen !== versionId) {
    seen = (await store.read("Patient", row.id))?.meta?.versionId;
    if (seen !== versionId) await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(seen, versionId);
  process.exit(0); // the store's Kafka producer and pool stay open; this test is the whole process
});
