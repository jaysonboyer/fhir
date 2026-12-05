import { EventEmitter } from "node:events";
import { Kafka, logLevel } from "kafkajs";
import { type LiveEvent, summarize, TASK_TOPIC } from "./fhir.ts";

// One Kafka consumer for the whole server (consumer group "care-dashboard"), fanned out to every open browser
// tab through an EventEmitter. One consumer per tab would make each tab its own group member or group.
// Started lazily by the first /api/events request; kept on globalThis so dev-server reloads reuse it.

const g = globalThis as unknown as { live?: Promise<EventEmitter> };

export function liveEvents(): Promise<EventEmitter> {
  g.live ??= start().catch((error) => {
    g.live = undefined; // let the next request try again, e.g. once Kafka is up
    throw error;
  });
  return g.live;
}

async function start(): Promise<EventEmitter> {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0); // one listener per open tab
  const kafka = new Kafka({
    clientId: "care-dashboard",
    brokers: [process.env.KAFKA_BROKER ?? "localhost:9092"],
    logLevel: logLevel.WARN,
  });
  // The care agent's topic may not exist yet, and a pattern subscription only matches topics that exist now.
  const admin = kafka.admin();
  await admin.connect();
  await admin.createTopics({ topics: [{ topic: TASK_TOPIC, numPartitions: 3 }], waitForLeaders: true });
  await admin.disconnect();
  const consumer = kafka.consumer({ groupId: "care-dashboard" });
  await consumer.connect();
  // fromBeginning false: a new group starts at the end of each partition, so the feed shows only new events.
  await consumer.subscribe({ topics: [/^fhir\.(?!dlq$)/, TASK_TOPIC], fromBeginning: false });
  await consumer.run({
    eachMessage: async ({ topic, message }) => {
      try {
        const event = summarize(topic, JSON.parse(message.value?.toString() ?? ""), message.key?.toString() ?? "");
        if (event?.time) emitter.emit("event", event satisfies LiveEvent);
      } catch {
        // Unparseable: the kafka-pipeline consumers already dead-letter these. A feed just skips them.
      }
    },
  });
  return emitter;
}
