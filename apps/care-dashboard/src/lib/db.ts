import pg from "pg";

// One pool per server process. Next's dev server re-evaluates modules on every edit, so the pool lives on
// globalThis; otherwise each edit would open ten more connections.
const g = globalThis as unknown as { pool?: pg.Pool; appTables?: Promise<unknown>; appTablesSql?: string };
g.pool ??= new pg.Pool({ connectionString: process.env.DATABASE_URL ?? "postgres://fhir:fhir@localhost:5433/fhir" });
const pool = g.pool;

export async function query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await pool.query(sql, params)).rows as T[];
}

export async function tableExists(name: string): Promise<boolean> {
  const [row] = await query<{ found: string | null }>("select to_regclass($1) as found", [`public.${name}`]);
  return row?.found != null;
}

// The tables this app owns, including the agents' (care_task, agent_audit, agent_usage). The FHIR data itself comes from kafka-pipeline's sink (fhir_resource) and its
// Spark risk job (patient_risk).
const APP_TABLES = `
    create table if not exists care_alert_ack (
      encounter_id text primary key,
      acknowledged_at timestamptz not null default now()
    );
    create table if not exists care_task (
      id serial primary key,
      encounter_id text not null unique, -- one task per alert: a redelivered Kafka message cannot draft twice
      patient_id text not null,
      priority text not null,
      summary text not null,
      actions jsonb not null,
      rationale text not null,
      status text not null default 'proposed', -- proposed, approved, rejected
      created_at timestamptz not null default now(),
      decided_at timestamptz
    );
    create table if not exists agent_audit (
      id serial primary key,
      run_id text not null,
      agent text not null,
      patient_id text not null,
      tool text not null,
      input jsonb not null,
      at timestamptz not null default now()
    );
    create table if not exists agent_usage (
      run_id text primary key,
      agent text not null,
      patient_id text not null,
      model text not null,
      input_tokens int not null,
      output_tokens int not null,
      cache_read_tokens int not null,
      cache_write_tokens int not null,
      stop_reason text,
      at timestamptz not null default now()
    );
    create table if not exists care_note (
      id serial primary key,
      patient_id text not null,
      text text not null,
      created_at timestamptz not null default now()
    );
    -- Added with clinician sign-in; "if not exists" upgrades a database created before it.
    alter table care_task add column if not exists run_id text, add column if not exists decided_by text;
    alter table agent_audit add column if not exists actor text; -- the clinician's fhirUser; null for the worker`;

// Runs once per process, and again when the SQL above changes: hot reload keeps globalThis, so a cache keyed
// only on "already ran" would never create a table added during development.
export function ensureAppTables() {
  if (g.appTablesSql !== APP_TABLES) {
    g.appTablesSql = APP_TABLES;
    g.appTables = pool.query(APP_TABLES);
  }
  return g.appTables;
}
