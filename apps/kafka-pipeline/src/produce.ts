import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type Bundle, bundleToEvents, byTime, type FhirEvent, TOPICS } from "./events.ts";
import { ensureTopics, newProducer } from "./kafka.ts";

// Replays Synthea's patients as a live feed: every resource from every bundle, merged into one timeline,
// sent to fhir.<ResourceType> keyed by patient id. Events before --since are a backfill sent at full speed;
// after it the replay is paced so you can watch them arrive.
//
// pnpm produce [--since 2025-06-01] [--days-per-second 7] [--poison 3]

const { values: opts } = parseArgs({
  options: {
    since: { type: "string", default: new Date(Date.now() - 180 * 86_400_000).toISOString().slice(0, 10) },
    "days-per-second": { type: "string", default: "7" },
    poison: { type: "string", default: "0" }, // malformed messages to slip in, for the DLQ drill
    partitions: { type: "string", default: "3" },
  },
});

const dir = fileURLToPath(new URL("../.cache/fhir/", import.meta.url));
let files: string[];
try {
  files = readdirSync(dir).filter((f) => f.endsWith(".json"));
} catch {
  throw new Error(`no bundles in ${dir}. Run: pnpm generate`);
}
const events: FhirEvent[] = files
  .flatMap((f) => bundleToEvents(JSON.parse(readFileSync(dir + f, "utf8")) as Bundle))
  .sort(byTime);

await ensureTopics(Number(opts.partitions));

const producer = newProducer();
await producer.connect();
process.on("SIGINT", async () => {
  await producer.disconnect();
  process.exit(0);
});

const since = Date.parse(opts.since);
const msPerSimDay = 1000 / Number(opts["days-per-second"]);
const backfill = events.filter((e) => Date.parse(e.time) < since);
const live = events.slice(backfill.length);
const toMessage = (e: FhirEvent) => ({ key: e.key, value: JSON.stringify(e.resource) });

console.log(`${files.length} patients, ${events.length} events: ${backfill.length} backfill, ${live.length} live`);
for (const topic of TOPICS) {
  const messages = backfill.filter((e) => e.topic === topic).map(toMessage);
  for (let i = 0; i < messages.length; i += 500) await producer.send({ topic, messages: messages.slice(i, i + 500) });
}
console.log(`Backfill sent. Replaying from ${opts.since} at ${opts["days-per-second"]} simulated days per second`);

const poisonAt = new Set(Array.from({ length: Number(opts.poison) }, () => Math.floor(Math.random() * live.length)));
const start = Date.now();
for (const [i, e] of live.entries()) {
  const due = start + ((Date.parse(e.time) - since) / 86_400_000) * msPerSimDay;
  if (due > Date.now()) await new Promise((r) => setTimeout(r, due - Date.now()));
  const message = poisonAt.has(i) ? { key: e.key, value: "{not json" } : toMessage(e);
  const [meta] = await producer.send({ topic: e.topic, messages: [message] });
  console.log(
    `${e.time.slice(0, 10)}  ${e.topic.padEnd(22)} p${meta.partition}@${meta.baseOffset}  patient ${e.key.slice(0, 8)}${poisonAt.has(i) ? "  (poison)" : ""}`,
  );
}
await producer.disconnect();
console.log("Replay done.");
