import { randomUUID } from "node:crypto";
import { Kafka, logLevel, Partitioners } from "kafkajs";
import { draftCareTask } from "../lib/agent/care-task.ts";
import { ensureAppTables, query } from "../lib/db.ts";
import { isAlertClass, type R, TASK_TOPIC } from "../lib/fhir.ts";

// The care agent worker: its own process and its own consumer group ("care-agent") on fhir.Encounter.
// For each new ED visit or admission it runs the agent, stores the proposed task, and announces it on the
// care.tasks topic so the dashboard's live feed and Alerts page pick it up.
//
// Every run calls the Claude API and costs money, so three limits apply:
//   - only encounters from the last CARE_AGENT_DAYS days (default 180), which skips a replay's backfill
//   - at most CARE_AGENT_MAX_RUNS runs per process (default 10); after that it logs and skips
//   - one task per encounter (care_task.encounter_id is unique), so a redelivered message never runs twice
// Messages are handled one at a time, so the agent never runs in parallel.
//
// Run: pnpm care-agent   (needs Claude Code signed in, see client.ts, and kafka-pipeline running)

const MAX_RUNS = Number(process.env.CARE_AGENT_MAX_RUNS ?? 10);
const WINDOW_MS = Number(process.env.CARE_AGENT_DAYS ?? 180) * 86_400_000;

const kafka = new Kafka({
  clientId: "care-agent",
  brokers: [process.env.KAFKA_BROKER ?? "localhost:9092"],
  logLevel: logLevel.WARN,
});
const admin = kafka.admin();
await admin.connect();
await admin.createTopics({ topics: [{ topic: TASK_TOPIC, numPartitions: 3 }], waitForLeaders: true });
await admin.disconnect();

await ensureAppTables();
const producer = kafka.producer({ createPartitioner: Partitioners.DefaultPartitioner });
const consumer = kafka.consumer({ groupId: "care-agent" });
await Promise.all([producer.connect(), consumer.connect()]);
// A new group starts at the end of the topic: only encounters produced from now on.
await consumer.subscribe({ topics: ["fhir.Encounter"], fromBeginning: false });

let runs = 0;
console.log(`care-agent: waiting for ED visits and admissions (at most ${MAX_RUNS} runs this process)`);

await consumer.run({
  eachMessage: async ({ message, heartbeat }) => {
    let encounter: R;
    try {
      encounter = JSON.parse(message.value?.toString() ?? "");
    } catch {
      return; // unparseable: kafka-pipeline's consumers dead-letter these
    }
    if (!isAlertClass(encounter.class?.code)) return;
    const start = Date.parse(encounter.period?.start);
    if (!(Date.now() - start < WINDOW_MS)) return;
    const patientId = message.key?.toString() ?? "";
    const [existing] = await query("select 1 from care_task where encounter_id = $1", [encounter.id]);
    if (existing) return;
    if (runs >= MAX_RUNS) {
      if (runs++ === MAX_RUNS)
        console.log(`care-agent: reached ${MAX_RUNS} runs, skipping the rest. Restart to reset.`);
      return;
    }
    runs++;

    const ctx = { runId: randomUUID(), agent: "care-task" as const, patientId };
    console.log(
      `care-agent: run ${runs}/${MAX_RUNS}, ${encounter.class.code} on ${encounter.period.start} for ${patientId.slice(0, 8)}`,
    );
    try {
      // A run takes about a minute, longer than the 30 s session timeout, and kafkajs only heartbeats between
      // messages. Without this the broker drops the worker from the group mid-run and redelivers.
      const beat = setInterval(() => heartbeat().catch(() => {}), 5_000);
      const { task, usage } = await draftCareTask(ctx, encounter).finally(() => clearInterval(beat));
      const cost = `${usage.input} in (${usage.cacheRead} cached) / ${usage.output} out tokens`;
      if (!task) {
        console.log(`care-agent: no task drafted (${cost})`);
        return;
      }
      const [row] = await query<{ id: number }>(
        `insert into care_task (encounter_id, patient_id, priority, summary, actions, rationale, run_id)
         values ($1, $2, $3, $4, $5, $6, $7) on conflict (encounter_id) do nothing returning id`,
        [encounter.id, patientId, task.priority, task.summary, JSON.stringify(task.actions), task.rationale, ctx.runId],
      );
      if (!row) return;
      await producer.send({
        topic: TASK_TOPIC,
        messages: [
          {
            key: patientId,
            value: JSON.stringify({
              taskId: row.id,
              priority: task.priority,
              summary: task.summary,
              time: encounter.period.start,
            }),
          },
        ],
      });
      console.log(`care-agent: ${task.priority} task #${row.id}: ${task.summary} (${cost})`);
    } catch (error) {
      // Logged and skipped, not retried: a retry loop on an API outage would spend without bound.
      console.error(`care-agent: run failed for encounter ${encounter.id}:`, (error as Error).message);
    }
  },
});

const stop = async () => {
  await Promise.all([consumer.disconnect(), producer.disconnect()]);
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
