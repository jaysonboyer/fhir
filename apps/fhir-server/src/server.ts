import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { patientId, TOPICS } from "kafka-pipeline/src/events.ts";
import { pgStore, type Resource, type Store } from "./store.ts";

// A FHIR R4 server (https://hl7.org/fhir/R4/http.html) over the data kafka-pipeline streams into Postgres.
// Reads come from fhir_resource. Writes are published to Kafka and reach the table through pg-sink, the table's
// only writer, so every consumer (alerts, care gaps, Spark) sees them too. The cost: a write answers 202 Accepted,
// and a read right after it may still return the previous version until the sink catches up.

// The types kafka-pipeline streams; anything else has no topic to write to and no rows to read.
const TYPES = TOPICS.map((topic) => topic.replace(/^fhir\./, ""));
const MAX_COUNT = 100;
const DEFAULT_COUNT = 20;

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

const outcome = (status: number, code: string, diagnostics: string): Reply => ({
  status,
  body: { resourceType: "OperationOutcome", issue: [{ severity: "error", code, diagnostics }] },
});
const etag = (r: Resource) => `W/"${r.meta?.versionId ?? "1"}"`;
const withEtag = (status: number, r: Resource, headers: Record<string, string> = {}): Reply => ({
  status,
  body: r,
  headers: { ETag: etag(r), ...headers },
});

// _count outside 1..MAX_COUNT is clamped rather than refused; a value that is not a number gets the default.
function clampCount(raw: string | null) {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isNaN(n) ? DEFAULT_COUNT : Math.min(MAX_COUNT, Math.max(1, n));
}

function capabilityStatement(): Reply {
  return {
    status: 200,
    body: {
      resourceType: "CapabilityStatement",
      status: "active",
      kind: "instance",
      fhirVersion: "4.0.1",
      format: ["json"],
      rest: [
        {
          mode: "server",
          resource: TYPES.map((type) => ({
            type,
            interaction: ["read", "search-type", "create", "update"].map((code) => ({ code })),
            searchParam: [
              { name: "patient", type: "reference" },
              { name: "_id", type: "token" },
              { name: "_count", type: "number" },
            ],
          })),
        },
      ],
    },
  };
}

async function search(store: Store, base: string, type: string, params: URLSearchParams): Promise<Reply> {
  const count = clampCount(params.get("_count"));
  const offset = Math.max(0, Number.parseInt(params.get("_offset") ?? "0", 10) || 0);
  const patient = params.get("patient") ?? undefined;
  const id = params.get("_id") ?? undefined;
  const { total, resources } = await store.search(type, { patient, id, count, offset });

  const page = (at: number) => {
    const q = new URLSearchParams(params);
    q.set("_count", String(count));
    q.set("_offset", String(at));
    return `${base}/${type}?${q}`;
  };
  // The server builds the next link; clients follow it as given and never construct one.
  const link = [{ relation: "self", url: page(offset) }];
  if (offset + count < total) link.push({ relation: "next", url: page(offset + count) });
  return {
    status: 200,
    body: {
      resourceType: "Bundle",
      type: "searchset",
      total,
      link,
      entry: resources.map((resource) => ({ fullUrl: `${base}/${type}/${resource.id}`, resource })),
    },
  };
}

// A write must be a streamed type, match the URL's type, and belong to a patient: the Kafka key is the patient id.
function refuseWrite(type: string, resource: Resource): Reply | undefined {
  if (!TYPES.includes(type)) return outcome(422, "not-supported", `${type} is not one of ${TYPES.join(", ")}`);
  if (resource?.resourceType !== type)
    return outcome(422, "invalid", `body is ${resource?.resourceType ?? "not a resource"}, URL says ${type}`);
  if (!patientId(resource)) return outcome(422, "required", "a write needs a patient: subject or patient reference");
}

async function publish(store: Store, resource: Resource, status: number, headers: Record<string, string> = {}) {
  try {
    await store.publish(resource);
  } catch (error) {
    const reason = error instanceof Error ? error.message : error;
    // A timed-out send is not cancelled: retrying a plain create could publish a second copy.
    return outcome(
      503,
      "transient",
      `could not publish to Kafka (${reason}); the write may still be delivered, so retry a create with If-None-Exist`,
    );
  }
  return withEtag(status, resource, headers);
}

async function create(store: Store, type: string, body: Resource, ifNoneExist: string | undefined): Promise<Reply> {
  if (ifNoneExist !== undefined && TYPES.includes(type)) {
    const q = new URLSearchParams(ifNoneExist);
    // Criteria this server cannot search on would match everything, so refuse them instead.
    const names = [...q.keys()];
    if (!names.length || names.some((name) => name !== "patient" && name !== "_id"))
      return outcome(400, "not-supported", `If-None-Exist supports patient and _id only, got "${ifNoneExist}"`);
    const { total, resources } = await store.search(type, {
      patient: q.get("patient") ?? undefined,
      id: q.get("_id") ?? undefined,
      count: 2,
      offset: 0,
    });
    if (total > 1) return outcome(412, "multiple-matches", `If-None-Exist "${ifNoneExist}" matched ${total}`);
    const [existing] = resources;
    if (existing) return withEtag(200, existing);
  }
  const id = randomUUID();
  const resource = { ...body, id, meta: { ...body?.meta, versionId: "1" } };
  return refuseWrite(type, resource) ?? publish(store, resource, 202, { Location: `/fhir/${type}/${id}` });
}

async function update(store: Store, type: string, id: string, body: Resource, ifMatch: string | undefined) {
  const resource = { ...body, id };
  const refused = refuseWrite(type, resource);
  if (refused) return refused;
  const current = await store.read(type, id);
  if (ifMatch && (!current || etag(current) !== ifMatch))
    return outcome(412, "conflict", `If-Match ${ifMatch} but current version is ${current ? etag(current) : "none"}`);
  // shortcut: If-Match checks the version Postgres has, so two writes in the sink's lag window can both pass, use a version check in the sink when writes contend
  const versionId = String(Number(current?.meta?.versionId ?? (current ? 1 : 0)) + 1);
  return publish(store, { ...resource, meta: { ...body?.meta, versionId } }, 202);
}

async function readJson(req: IncomingMessage): Promise<Resource | undefined> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

async function route(store: Store, req: IncomingMessage, base: string): Promise<Reply> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/health") return { status: 200, body: { ok: true } };
  const [, root, type, id, ...rest] = url.pathname.split("/");
  if (root !== "fhir" || !type || rest.length) return outcome(404, "not-found", `no route for ${url.pathname}`);
  if (type === "metadata" && req.method === "GET") return capabilityStatement();

  if (req.method === "GET") {
    if (!TYPES.includes(type)) return outcome(404, "not-found", `${type} is not served here`);
    if (!id) return search(store, base, type, url.searchParams);
    const found = await store.read(type, id);
    return found ? withEtag(200, found) : outcome(404, "not-found", `${type}/${id} not found`);
  }
  if (req.method === "POST" && !id) {
    const body = await readJson(req);
    if (!body) return outcome(400, "structure", "body is not JSON");
    return create(store, type, body, header(req, "if-none-exist"));
  }
  if (req.method === "PUT" && id) {
    const body = await readJson(req);
    if (!body) return outcome(400, "structure", "body is not JSON");
    return update(store, type, id, body, header(req, "if-match"));
  }
  return outcome(405, "not-supported", `${req.method} ${url.pathname} is not supported`);
}

const header = (req: IncomingMessage, name: string) => {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

export function createHandler(store: Store, opts: { base?: string } = {}) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const base = opts.base ?? `http://${req.headers.host}/fhir`;
    let reply: Reply;
    try {
      reply = await route(store, req, base);
    } catch (error) {
      console.error(error);
      reply = outcome(500, "exception", "the server failed; see its log");
    }
    res.writeHead(reply.status, { "Content-Type": "application/fhir+json", ...reply.headers });
    res.end(reply.body === undefined ? undefined : JSON.stringify(reply.body));
  };
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3007);
  const store = pgStore(process.env.DATABASE_URL ?? "postgres://fhir:fhir@localhost:5433/fhir");
  // Localhost only: smart-auth is the way in from outside, and it checks the token first.
  createServer(createHandler(store)).listen(port, "127.0.0.1", () =>
    console.log(`FHIR server on http://127.0.0.1:${port}/fhir — reads Postgres, writes to Kafka`),
  );
}
