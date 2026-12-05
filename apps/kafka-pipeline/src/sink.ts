import pg from "pg";
import { patientId } from "./events.ts";
import { consume, where } from "./kafka.ts";

// Consumer group "pg-sink": writes every resource to Postgres, one row per resource.
// Kafka delivers at least once, so the write is an upsert on (type, id): a duplicate rewrites the same row.
// Run `pnpm produce` twice and the row count does not change.

const db = new pg.Pool({ connectionString: "postgres://fhir:fhir@localhost:5433/fhir" });
await db.query(`create table if not exists fhir_resource (
  type text not null,
  id text not null,
  patient_id text not null,
  body jsonb not null,
  kafka_offset text not null,
  updated_at timestamptz not null default now(),
  primary key (type, id)
)`);

let written = 0;
await consume("pg-sink", [/^fhir\.(?!dlq$)/], async (resource, p) => {
  await db.query(
    `insert into fhir_resource (type, id, patient_id, body, kafka_offset) values ($1, $2, $3, $4, $5)
     on conflict (type, id) do update set body = excluded.body, kafka_offset = excluded.kafka_offset, updated_at = now()`,
    [resource.resourceType, resource.id, patientId(resource), resource, where(p)],
  );
  if (++written % 500 === 0) console.log(`[pg-sink] ${written} upserts, latest ${where(p)}`);
});
