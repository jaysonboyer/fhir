import { patientId } from "kafka-pipeline/src/events.ts";
import { newProducer } from "kafka-pipeline/src/kafka.ts";
import pg from "pg";

export type Resource = { resourceType: string; id: string; meta?: { versionId?: string }; [k: string]: unknown };
export type SearchQuery = { patient?: string; id?: string; count: number; offset: number };

// Reads come from Postgres (what pg-sink wrote); writes go to Kafka, never straight to the table.
export interface Store {
  read(type: string, id: string): Promise<Resource | undefined>;
  search(type: string, q: SearchQuery): Promise<{ total: number; resources: Resource[] }>;
  publish(resource: Resource): Promise<void>;
}

const matches = (r: Resource, type: string, q: Omit<SearchQuery, "count" | "offset">) =>
  r.resourceType === type && (!q.id || r.id === q.id) && (!q.patient || patientId(r) === q.patient);

// For tests. Writes are recorded in `published`; reads only see them with applyWrites, because the real store
// only sees them once pg-sink has consumed them.
export function memoryStore(
  seed: Resource[] = [],
  opts: { applyWrites?: boolean } = {},
): Store & { published: Resource[] } {
  const rows = new Map(seed.map((r) => [`${r.resourceType}/${r.id}`, r]));
  const published: Resource[] = [];
  return {
    published,
    read: async (type, id) => rows.get(`${type}/${id}`),
    search: async (type, q) => {
      const all = [...rows.values()].filter((r) => matches(r, type, q)).sort((a, b) => a.id.localeCompare(b.id));
      return { total: all.length, resources: all.slice(q.offset, q.offset + q.count) };
    },
    publish: async (resource) => {
      published.push(resource);
      if (opts.applyWrites) rows.set(`${resource.resourceType}/${resource.id}`, resource);
    },
  };
}

export function pgStore(databaseUrl: string): Store {
  const db = new pg.Pool({ connectionString: databaseUrl });
  let producer: Promise<ReturnType<typeof newProducer>> | undefined;
  const connected = () => {
    producer ??= (async () => {
      const p = newProducer();
      await p.connect();
      return p;
    })().catch((error) => {
      producer = undefined; // try again on the next write instead of failing forever
      throw error;
    });
    return producer;
  };

  return {
    async read(type, id) {
      const { rows } = await db.query("select body from fhir_resource where type = $1 and id = $2", [type, id]);
      return rows[0]?.body;
    },
    async search(type, q) {
      const where = ["type = $1"];
      const params: unknown[] = [type];
      if (q.patient) where.push(`patient_id = $${params.push(q.patient)}`);
      if (q.id) where.push(`id = $${params.push(q.id)}`);
      const { rows } = await db.query(
        `select body, count(*) over () as total from fhir_resource where ${where.join(" and ")}
         order by id limit $${params.push(q.count)} offset $${params.push(q.offset)}`,
        params,
      );
      // A page past the end has no rows to carry the window count, so count separately then.
      const total = rows.length
        ? Number(rows[0].total)
        : Number(
            (await db.query(`select count(*) from fhir_resource where ${where.join(" and ")}`, params.slice(0, -2)))
              .rows[0].count,
          );
      return { total, resources: rows.map((r) => r.body) };
    },
    async publish(resource) {
      const send = connected().then((p) =>
        p.send({
          topic: `fhir.${resource.resourceType}`,
          messages: [{ key: patientId(resource), value: JSON.stringify(resource) }],
        }),
      );
      send.catch(() => {}); // if the timeout wins, a late failure must not become an unhandled rejection
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Kafka did not answer in 5000 ms")), 5000);
      });
      try {
        await Promise.race([send, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
