import { type EachMessagePayload, Kafka, logLevel, Partitioners } from "kafkajs";
import { DLQ, type R, TOPICS } from "./events.ts";

// shortcut: kafkajs is unmaintained since 2023 but pure JS and the most documented; switch to
// @confluentinc/kafka-javascript (same API shape, librdkafka underneath) for anything real.
export const kafka = new Kafka({ clientId: "fhir-lab", brokers: ["localhost:9092"], logLevel: logLevel.WARN });

// Auto-create is off in docker-compose.yml, so whoever starts first (producer or a consumer) creates the topics.
// Consumers need them to exist before subscribing: a regex subscription only matches topics that exist then.
export async function ensureTopics(numPartitions = 3) {
  const admin = kafka.admin();
  await admin.connect();
  const created = await admin.createTopics({
    waitForLeaders: true,
    topics: [...TOPICS, DLQ].map((topic) => ({ topic, numPartitions })),
  });
  if (created) console.log(`Created ${TOPICS.length + 1} topics with ${numPartitions} partitions each`);
  await admin.disconnect();
}

export const newProducer = () => kafka.producer({ createPartitioner: Partitioners.DefaultPartitioner });

// A consumer group: every process started with the same groupId shares the partitions between them.
// handle() throwing on a bad message would stall the partition forever, so bad messages go to the DLQ.
export async function consume(
  groupId: string,
  topics: (string | RegExp)[],
  handle: (resource: R, p: EachMessagePayload) => Promise<void> | void,
) {
  await ensureTopics();
  const consumer = kafka.consumer({ groupId });
  const dlq = newProducer();
  await Promise.all([consumer.connect(), dlq.connect()]);
  await consumer.subscribe({ topics, fromBeginning: true });
  consumer.on(consumer.events.GROUP_JOIN, ({ payload }) =>
    console.log(`[${groupId}] joined group, assigned partitions:`, JSON.stringify(payload.memberAssignment)),
  );
  await consumer.run({
    partitionsConsumedConcurrently: 4, // order still holds within a partition, which is what the patient key relies on
    eachMessage: async (p) => {
      let resource: R;
      try {
        resource = JSON.parse(p.message.value?.toString() ?? "");
      } catch (error) {
        console.log(`[${groupId}] ${p.topic}/${p.partition}@${p.message.offset} unparseable, sent to ${DLQ}`);
        await dlq.send({
          topic: DLQ,
          messages: [
            {
              key: p.message.key,
              value: p.message.value,
              headers: { ...p.message.headers, error: String(error), source: p.topic },
            },
          ],
        });
        return;
      }
      await handle(resource, p);
    },
  });
  const stop = async () => {
    await Promise.all([consumer.disconnect(), dlq.disconnect()]);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

export const where = (p: EachMessagePayload) => `${p.topic}/p${p.partition}@${p.message.offset}`;
