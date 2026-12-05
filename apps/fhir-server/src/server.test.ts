import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createHandler } from "./server.ts";
import { memoryStore, type Resource, type Store } from "./store.ts";

const patient = (id: string): Resource => ({ resourceType: "Patient", id, name: [{ family: id }] });
const observation = (id: string, patientId: string): Resource => ({
  resourceType: "Observation",
  id,
  status: "final",
  code: { text: "Heart rate" },
  subject: { reference: `Patient/${patientId}` },
});
const seed = () => [patient("p1"), patient("p2"), observation("o1", "p1"), observation("o2", "p2")];

async function start(t: { after: (fn: () => void) => void }, store: Store) {
  const server = createServer(createHandler(store)).listen(0);
  t.after(() => server.close());
  await new Promise((r) => server.once("listening", r));
  return `http://localhost:${(server.address() as AddressInfo).port}/fhir`;
}

const json = { "Content-Type": "application/fhir+json" };
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });
const put = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "PUT", headers: { ...json, ...headers }, body: JSON.stringify(body) });
const newObservation = (patientId?: string) => ({
  resourceType: "Observation",
  status: "final",
  code: { text: "Heart rate" },
  ...(patientId ? { subject: { reference: `Patient/${patientId}` } } : {}),
});

test("read returns the resource with its ETag", async (t) => {
  const base = await start(t, memoryStore(seed()));
  const res = await fetch(`${base}/Patient/p1`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("etag"), 'W/"1"');
  assert.equal((await res.json()).id, "p1");
});

test("unknown type or id is 404 OperationOutcome", async (t) => {
  const base = await start(t, memoryStore(seed()));
  for (const path of ["/Spaceship/x", "/Patient/nope"]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 404, path);
    assert.equal((await res.json()).resourceType, "OperationOutcome", path);
  }
});

test("search by patient pages with a next link", async (t) => {
  const many = Array.from({ length: 25 }, (_, i) => observation(`m${i}`, "p1"));
  const base = await start(t, memoryStore([patient("p1"), patient("p2"), observation("other", "p2"), ...many]));
  const ids = new Set<string>();
  let url: string | undefined = `${base}/Observation?patient=p1&_count=10`;
  let pages = 0;
  while (url) {
    const bundle = await (await fetch(url)).json();
    if (pages === 0) {
      assert.equal(bundle.resourceType, "Bundle");
      assert.equal(bundle.type, "searchset");
      assert.equal(bundle.total, 25);
      assert.equal(bundle.entry.length, 10);
    }
    for (const e of bundle.entry) ids.add(e.resource.id);
    url = bundle.link.find((l: { relation: string }) => l.relation === "next")?.url;
    pages++;
  }
  assert.equal(pages, 3);
  assert.equal(ids.size, 25);
  assert.ok(!ids.has("other"));
});

test("_count is clamped", async (t) => {
  const many = Array.from({ length: 150 }, (_, i) => observation(`m${i}`, "p1"));
  const base = await start(t, memoryStore(many));
  const entries = async (count: string) =>
    (await (await fetch(`${base}/Observation?_count=${count}`)).json()).entry.length;
  assert.equal(await entries("0"), 1);
  assert.equal(await entries("-5"), 1);
  assert.equal(await entries("10000"), 100);
  assert.equal(await entries("abc"), 20);
});

test("create publishes and answers 202", async (t) => {
  const store = memoryStore(seed());
  const base = await start(t, store);
  const res = await post(`${base}/Observation`, newObservation("p1"));
  assert.equal(res.status, 202);
  assert.match(res.headers.get("location") ?? "", /^\/fhir\/Observation\/[0-9a-f-]{36}$/);
  assert.equal(res.headers.get("etag"), 'W/"1"');
  assert.equal(store.published.length, 1);
  assert.equal(store.published[0]?.meta?.versionId, "1");
});

test("conditional create finds the existing match", async (t) => {
  const store = memoryStore(seed());
  const base = await start(t, store);
  const res = await post(`${base}/Observation`, newObservation("p1"), { "If-None-Exist": "_id=o1" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, "o1");
  assert.equal(store.published.length, 0);
});

test("conditional create with more than one match is 412", async (t) => {
  const store = memoryStore([...seed(), observation("o3", "p1")]);
  const base = await start(t, store);
  const res = await post(`${base}/Observation`, newObservation("p1"), { "If-None-Exist": "patient=p1" });
  assert.equal(res.status, 412);
  assert.equal(store.published.length, 0);
});

test("update needs the current version", async (t) => {
  const store = memoryStore(seed());
  const base = await start(t, store);
  const changed = { ...observation("o1", "p1"), status: "amended" };
  assert.equal((await put(`${base}/Observation/o1`, changed, { "If-Match": 'W/"9"' })).status, 412);
  assert.equal(store.published.length, 0);
  const res = await put(`${base}/Observation/o1`, changed, { "If-Match": 'W/"1"' });
  assert.equal(res.status, 202);
  assert.equal(res.headers.get("etag"), 'W/"2"');
  assert.equal(store.published[0]?.meta?.versionId, "2");
});

test("a write with no patient is refused", async (t) => {
  const store = memoryStore(seed());
  const base = await start(t, store);
  for (const [url, body] of [
    [`${base}/Observation`, newObservation()],
    [`${base}/Practitioner`, { resourceType: "Practitioner" }],
    [`${base}/Patient`, { resourceType: "Observation" }],
  ] as const) {
    const res = await post(url, body);
    assert.equal(res.status, 422, url);
    assert.equal((await res.json()).resourceType, "OperationOutcome");
  }
  assert.equal(store.published.length, 0);
});

test("Kafka down is 503", async (t) => {
  const down: Store = {
    ...memoryStore(seed()),
    publish: () => Promise.reject(new Error("broker unreachable")),
  };
  const base = await start(t, down);
  const res = await post(`${base}/Observation`, newObservation("p1"));
  assert.equal(res.status, 503);
  assert.equal((await res.json()).resourceType, "OperationOutcome");
});

test("a read right after a write returns the old version", async (t) => {
  // Writes go through Kafka and pg-sink; until the sink catches up, reads see the previous version.
  const base = await start(t, memoryStore(seed()));
  const changed = { ...observation("o1", "p1"), status: "amended" };
  assert.equal((await put(`${base}/Observation/o1`, changed, { "If-Match": 'W/"1"' })).status, 202);
  const res = await fetch(`${base}/Observation/o1`);
  assert.equal(res.headers.get("etag"), 'W/"1"');
  assert.equal((await res.json()).status, "final");
});

test("metadata lists the streamed types", async (t) => {
  const base = await start(t, memoryStore(seed()));
  const cap = await (await fetch(`${base}/metadata`)).json();
  assert.equal(cap.resourceType, "CapabilityStatement");
  const types = cap.rest[0].resource.map((r: { type: string }) => r.type);
  assert.ok(types.includes("Patient") && types.includes("Observation"));
  assert.ok(!types.includes("Practitioner"));
});

test("If-None-Exist with an unsupported parameter is 400, not a match on everything", async (t) => {
  const store = memoryStore([observation("only", "p1")]);
  const base = await start(t, store);
  for (const criteria of ["identifier=sys|123", "", "patient=p1&code=1234"]) {
    const res = await post(`${base}/Observation`, newObservation("p1"), { "If-None-Exist": criteria });
    assert.equal(res.status, 400, criteria);
    assert.equal((await res.json()).resourceType, "OperationOutcome");
  }
  assert.equal(store.published.length, 0);
});

test("a timed-out write says it may still land", async (t) => {
  const down: Store = { ...memoryStore(seed()), publish: () => Promise.reject(new Error("timeout")) };
  const base = await start(t, down);
  const body = await (await post(`${base}/Observation`, newObservation("p1"))).json();
  assert.match(body.issue[0].diagnostics, /may still be delivered/);
});
