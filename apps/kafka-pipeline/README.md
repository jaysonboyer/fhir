# kafka-pipeline

Synthetic patients from [Synthea](https://mitre.github.io/fhir-for-research/modules/synthea-overview), replayed
through Kafka as a live clinical event feed. Three independent services react to that feed the way a
value-based-care platform would: alerting practices to ED visits, tracking care gaps, and keeping a patient record.
Apache Spark (Scala) reads the same feed for analytics: it lands it in a Parquet data lake, finds frequent ED
users in event-time windows, and scores every patient's risk in a nightly-style batch job.

To see the data in a UI, run [care-dashboard](../care-dashboard/README.md): patient records, charts, an alerts
inbox and a live feed, all reading what this pipeline writes.

It is practice for a system design question like *"design a system that ingests clinical events from thousands of
practices and alerts care teams"*. You can run it, break it, and watch what Kafka does.

- [The big picture](#the-big-picture)
- [Run it](#run-it)
- [How it works, step by step](#how-it-works-step-by-step)
- [Analytics with Spark](#analytics-with-spark)
- [Drills](#drills)
- [Connecting to Postgres](#connecting-to-postgres)
- [Troubleshooting](#troubleshooting)
- [What this leaves out](#what-this-leaves-out)
- [Files](#files)

## The big picture

```mermaid
flowchart LR
    S["Synthea<br/>FHIR bundles<br/>.cache/fhir/"] --> P["produce.ts"]
    P --> T1["fhir.Encounter"]
    P --> T2["fhir.Observation"]
    P --> T3["fhir.Patient, fhir.Condition,<br/>fhir.Claim, ... (8 topics)"]
    T1 --> A["alerts.ts<br/>group: adt-alerts"]
    T2 --> G["care-gaps.ts<br/>group: care-gaps"]
    T1 --> K["sink.ts<br/>group: pg-sink"]
    T2 --> K
    T3 --> K
    K --> DB[("Postgres<br/>fhir_resource,<br/>patient_risk")]
    T1 --> SL["Spark: lake.scala<br/>streaming"]
    T2 --> SL
    T3 --> SL
    T1 --> SE["Spark: ed-windows.scala<br/>streaming"]
    SL --> LK[("Parquet lake<br/>.cache/lake/")]
    LK --> SR["Spark: risk.scala<br/>batch"]
    SR --> DB
    A -. "bad message" .-> D["fhir.dlq"]
    G -. "bad message" .-> D
    K -. "bad message" .-> D
```

| Piece | What it is | Real-world equivalent |
|---|---|---|
| Synthea | Generates realistic fake patients with full medical histories | The EHRs at each practice |
| `produce.ts` | Turns those histories into a stream of events | An integration engine receiving HL7/FHIR feeds |
| Kafka topics | Durable, ordered logs of events, one per resource type | The event backbone |
| `alerts.ts` | Flags ED visits and hospital admissions | ADT notifications to a practice's care team |
| `care-gaps.ts` | Opens a gap when a patient's HbA1c goes above 7% | Quality and care-gap programs |
| `sink.ts` | Writes every resource to Postgres | The longitudinal patient record / analytics store |
| `fhir.dlq` | Where unreadable messages go | Dead-letter queue for an operations team to inspect |
| Spark `lake.scala` | Copies every event into Parquet files | Landing raw data in a data lake (S3, GCS) |
| Spark `ed-windows.scala` | Finds patients with 2+ ED visits in 30 days, as events arrive | Streaming analytics: utilization monitoring |
| Spark `risk.scala` | Scores every patient from the lake, writes `patient_risk` | The nightly risk-stratification job |

[care-dashboard](../care-dashboard/README.md) reads the same topics too: a live-feed consumer for its browser tabs,
and a Claude care agent that drafts follow-up tasks for ED visits and admissions and announces them on a
`care.tasks` topic. The [root README](../../README.md#the-kafka-spark-and-agents-system) shows the whole system.

## Run it

Needs Docker and Java 17+ (Synthea is a Java program).

To run all of it at once, this pipeline, the Spark jobs and the dashboard with its agents, use `pnpm demo` from the
repo root: one tmux session with a pane per process (see
[Run it in one terminal](../../README.md#run-it-in-one-terminal)). The steps below run the pipeline on its own.

```bash
cd apps/kafka-pipeline
pnpm up            # Kafka on :9092, Kafka UI on http://localhost:8080, Postgres on :5433
pnpm generate      # downloads Synthea once (~150 MB), writes 50 patients to .cache/fhir/
```

Then start each of these **in its own terminal tab**. Do not join them with `|`: that pipes one program's output
into the next one (see [Troubleshooting](#troubleshooting)).

```bash
pnpm alerts        # tab 1
pnpm care-gaps     # tab 2
pnpm sink          # tab 3
pnpm produce       # tab 4, start this last
```

Open http://localhost:8080 while it runs. **Topics** shows messages per partition; **Consumers** shows each
group's lag.

The Spark jobs are optional; see [Analytics with Spark](#analytics-with-spark).

When finished: `pnpm down` stops everything and deletes the Kafka and Postgres data. The generated patients in
`.cache/` stay. Run `pnpm generate 200` for a bigger population.

### Producer options

| Option | Default | What it does |
|---|---|---|
| `--since 2025-01-01` | six months ago | Events before this date are the backfill, sent at full speed |
| `--days-per-second 30` | `7` | How fast the live part replays |
| `--poison 3` | `0` | Slip in malformed messages to exercise the dead-letter queue |
| `--partitions 6` | `3` | Partitions per topic, only when the topics are first created |

Pass them after the script name: `pnpm produce --days-per-second 30 --poison 3`.

Expect a few kafkajs `ERROR` lines when things start ("group coordinator is not available", "Topic creation
errors" when two processes race to create the topics). Kafka is still starting up; the client retries, and they
are harmless.

## How it works, step by step

### 1. The source: Synthea

`pnpm generate` runs Synthea, which simulates each fake patient from birth to today: well visits, illnesses,
labs, prescriptions, ED trips, claims. It writes one **FHIR Bundle per patient**, a JSON file holding everything
that ever happened to that person.

That is a **batch**: complete histories sitting on disk. Real systems receive events one at a time as they
happen, so the producer turns the batch into a stream.

### 2. The producer: from bundles to a stream

```mermaid
flowchart LR
    B["One bundle per patient<br/>(whole history)"] --> E["Split into events<br/>one per resource,<br/>stamped with when it happened"]
    E --> M["Merge all patients<br/>into one timeline,<br/>sorted by time"]
    M --> BF["Backfill<br/>older than --since<br/>sent in fast batches"]
    M --> L["Live<br/>paced at --days-per-second"]
    BF --> K["Kafka"]
    L --> K
```

`produce.ts` does four things:

1. **Splits the bundles into events.** Each resource becomes one event, stamped with when it happened in the
   simulation: an Encounter's `period.start`, a lab Observation's `effectiveDateTime`, and so on
   (`timeOf` in [src/events.ts](src/events.ts)). Eight resource types are streamed; the rest are skipped.
2. **Merges every patient into one timeline**, sorted by time. That is the order a live feed from many practices
   would arrive in.
3. **Routes each event to a topic by resource type**: `fhir.Encounter`, `fhir.Observation`, and so on. A topic is
   a named, append-only log.
4. **Keys each message by patient id.** This is the most important design decision in the pipeline; see below.

Old history is sent fast (the **backfill**), then the last six months are replayed slowly so you can watch events
arrive (the **live** phase). That mirrors onboarding a new practice: load its history, then stream new activity.

### 3. Partitions and the patient key

Each topic is split into **partitions** (3 here). Kafka picks a message's partition by hashing its **key**. Every
message is keyed by patient id, so the same patient always lands on the same partition.

```mermaid
flowchart LR
    subgraph producer["Producer: hash(patient id) picks the partition"]
        A1["Patient A, A1c 6.8"]
        A2["Patient A, A1c 7.3"]
        B1["Patient B, ED visit"]
        C1["Patient C, A1c 7.1"]
    end
    subgraph topic["Topic fhir.Observation"]
        P0["Partition 0<br/>A 6.8, then A 7.3"]
        P1["Partition 1<br/>C 7.1"]
        P2["Partition 2<br/>..."]
    end
    A1 --> P0
    A2 --> P0
    C1 --> P1
```

This matters because **Kafka only guarantees order within a partition**. With the patient key:

- One patient's events are always read in the order they happened.
- One patient's events are always read by the same consumer, so that consumer can keep state about the patient.

With a random key, patient A's two lab results could land on different partitions, be read by different
consumers, and arrive out of order. The care-gap logic would then be wrong.

### 4. Kafka: a log, not a queue

One broker stores the topics. Unlike a queue, **reading a message does not delete it.** Each reader tracks its
own position in each partition, its **offset**, and messages stay until the retention period runs out.

That gives two properties the rest of the design depends on:

- **Several services can read the same data independently.** The alerts service reading an Encounter does not
  stop the sink from reading it too.
- **A service can rewind and replay history.** Fix a bug or add a new rule, reset the offsets, and the service
  recomputes everything from the log (drill 4).

### 5. Consumer groups

A **consumer group** is one logical service. Kafka divides a topic's partitions among the running members of a
group. Different groups never affect each other: each group gets every message.

```mermaid
flowchart LR
    subgraph topic["fhir.Encounter"]
        P0["Partition 0"]
        P1["Partition 1"]
        P2["Partition 2"]
    end
    subgraph alerts["Group adt-alerts (2 members running)"]
        A1["alerts #1"]
        A2["alerts #2"]
    end
    subgraph sink["Group pg-sink (1 member)"]
        S1["sink #1"]
    end
    P0 --> A1
    P1 --> A1
    P2 --> A2
    P0 --> S1
    P1 --> S1
    P2 --> S1
```

Start a second `pnpm alerts` and Kafka moves some partitions from the first member to the new one. That is a
**rebalance**. Stop one and its partitions move back. A group can have at most as many busy members as there are
partitions: a 4th member of a 3-partition topic sits idle.

The pipeline's three groups each teach something different:

| Group | Reads | Does | What it teaches |
|---|---|---|---|
| `adt-alerts` | `fhir.Encounter` | If the encounter class is ED (`EMER`) or inpatient (`IMP`), prints an alert | **Stateless.** Any member can handle any message, so it scales by adding members |
| `care-gaps` | `fhir.Observation` | Remembers each patient's last HbA1c; prints `GAP OPENED` when it crosses 7%, `GAP CLOSED` when it drops back | **Stateful.** Correct only because the patient key brings all of a patient's labs, in order, to one consumer |
| `pg-sink` | every `fhir.*` topic except the DLQ | Upserts each resource into Postgres | **Idempotent.** A duplicate message rewrites the same row instead of adding one |

[care-dashboard](../care-dashboard/README.md) adds two more:

| Group | Reads | Does | What it teaches |
|---|---|---|---|
| `care-dashboard` | every `fhir.*` topic except the DLQ, and `care.tasks` | Forwards each event to every open browser tab over Server-Sent Events | **Fan-out.** One group member, many tabs |
| `care-agent` | `fhir.Encounter` | For each recent ED visit or admission, runs a Claude agent that drafts a follow-up task | **Slow consumers.** A run takes about a minute, so the worker heartbeats during it, and a unique key per encounter makes redelivery harmless |

The 7% threshold is the ADA target for most adults with diabetes. Quality measures use 8% and 9%, but Synthea's
patients rarely go that high, so a 9% rule would almost never fire.

### 6. Processing a message: at-least-once delivery

All three services use one helper, `consume()` in [src/kafka.ts](src/kafka.ts). For each message:

```mermaid
sequenceDiagram
    participant K as Kafka
    participant C as Consumer
    participant H as Handler (alert, gap, or upsert)
    participant D as fhir.dlq
    K->>C: message at offset N
    alt valid JSON
        C->>H: handle(resource)
        H-->>C: done
    else unparseable
        C->>D: send message, with headers "error" and "source"
    end
    C->>K: commit offset N (periodically)
    Note over C,K: Crash before the commit means offset N is read again after restart
```

The offset is committed **after** the message is handled. If the consumer crashes in between, it re-reads the
message on restart. Messages are never lost but can be processed twice: **at-least-once delivery**.

That is why the sink is an upsert on `(type, id)`:

```sql
insert into fhir_resource (type, id, patient_id, body, kafka_offset) values (...)
on conflict (type, id) do update set body = excluded.body, ...
```

A duplicate rewrites the same row. Making consumers idempotent like this is much simpler than Kafka's
exactly-once transactions, and it also absorbs duplicates the producer sends (run `pnpm produce` twice: the row
count does not change).

Each consumer handles 4 partitions concurrently (`partitionsConsumedConcurrently`). Order still holds within each
partition, which is all the patient key needs.

### 7. Bad messages: the dead-letter queue

If a message is not valid JSON, the consumer sends it to `fhir.dlq` and moves on. The alternative is worse than
it looks: if the consumer crashed, it would restart, read the same bad message, crash again, and that partition
would be stuck forever. Everything behind the bad message, for every patient on that partition, would stop.

The DLQ copy keeps the original key and value, plus two headers: `source` (the topic it came from) and `error`
(why it failed). Someone can inspect it in Kafka UI, fix the cause, and send it back.

Each group dead-letters on its own, so a bad message read by two groups lands in the DLQ twice. Whether that is
what you want is a design question (drill 5).

### 8. Topic creation

Auto-creation is off in [docker-compose.yml](docker-compose.yml), as it usually is in production, so topics only
exist when someone creates them on purpose. `ensureTopics()` creates all nine topics (eight resource types plus
the DLQ) with 3 partitions each. The producer and every consumer call it on startup, so the start order does not
matter. Consumers need the topics to exist before they subscribe: the sink subscribes with a pattern
(`/^fhir\.(?!dlq$)/`), and a pattern only matches topics that exist at that moment.

## Analytics with Spark

The three Node services react to one event at a time. Analytics needs the opposite: many events at once, across
patients and across time. That is Spark's job. Spark reads the same Kafka topics as the services, without
affecting them, because Kafka is a log (step 4).

```mermaid
flowchart LR
    K["Kafka<br/>fhir.* topics"] --> L["lake.scala<br/>Structured Streaming<br/>every 10 s"]
    K --> E["ed-windows.scala<br/>Structured Streaming<br/>every 5 s"]
    L --> P[("Parquet lake<br/>.cache/lake/<br/>resource_type=.../event_year=...")]
    L --> C[("Checkpoint<br/>.cache/checkpoints/lake")]
    E --> O["Console:<br/>frequent ED utilizers"]
    P --> R["risk.scala<br/>batch, run on demand"]
    R --> DB[("Postgres<br/>patient_risk")]
```

The jobs are Scala scripts in [spark/](spark/), run by `spark-shell` inside the official `apache/spark:4.0.1`
Docker image (Spark 4, Scala 2.13, Java 17). Nothing to install or build. The first run pulls the image (about
1 GB) and downloads the Kafka connector into `.cache/ivy/`.

```bash
pnpm spark:lake          # streaming, Ctrl-C to stop. Spark UI: http://localhost:4040
pnpm spark:ed-windows    # streaming, Ctrl-C to stop. Spark UI: http://localhost:4041
pnpm spark:risk          # batch: needs the lake, so run spark:lake first. Exits when done
```

Run them alongside the Node services, each in its own tab, while `pnpm produce` runs or after it has finished.
In the Spark UI, the **Structured Streaming** tab shows input rate, batch duration and the watermark per batch.

### Job 1: `lake.scala`, Kafka to a Parquet data lake

Reads every `fhir.*` topic except the DLQ and writes Parquet files every 10 seconds, one folder per resource type
and year: `.cache/lake/resource_type=Encounter/event_year=2025/part-....parquet`. Each row keeps the raw FHIR
JSON plus the columns analytics needs: `patient_id`, `id`, `event_time`, and where it came from in Kafka
(`kafka_partition`, `kafka_offset`, `kafka_time`).

What it teaches:

- **Micro-batches.** Structured Streaming runs a small batch job every trigger interval (10 seconds) over whatever
  arrived since the last one. The same DataFrame code works for batch and streaming.
- **Checkpoints and exactly-once output.** After each micro-batch Spark records two things together in
  `.cache/checkpoints/lake`: the Kafka offsets it read up to and the files it wrote (`_spark_metadata/`). Stop it
  and start it again and it carries on where it stopped. If it crashes mid-batch, that batch is redone, and the
  half-written files are never listed, so readers never see them. That is exactly-once **output**, which is
  different from exactly-once **data**: if the producer sent a resource twice, Kafka has two records and the lake
  has two rows. `risk.scala` removes those.
- **Event time vs processing time.** `kafka_time` is when the message was produced (processing time).
  `event_time` is when the visit or lab actually happened. Analytics almost always wants event time.
- **Partitioning the lake.** Folders by resource type and year let a query read only the files it needs
  (partition pruning). Partitioning too finely (by day, for decades of history) makes thousands of tiny files,
  which is the classic small-files problem.

### Job 2: `ed-windows.scala`, windows and watermarks

Reads `fhir.Encounter` straight from Kafka, keeps the ED visits, and counts them per patient in **30-day
windows that start every 10 days** (sliding windows). A patient with 2 or more ED visits in one window is a
"frequent ED utilizer", a common target for care-management outreach. Each micro-batch prints the windows that
changed.

```mermaid
flowchart LR
    subgraph time["Event time"]
        W1["Window Jan 1 - Jan 31"]
        W2["Window Jan 11 - Feb 10"]
        W3["Window Jan 21 - Feb 20"]
    end
    V1["ED visit Jan 15"] --> W1
    V1 --> W2
    V2["ED visit Jan 25"] --> W1
    V2 --> W2
    V2 --> W3
```

A visit belongs to every window that covers it, so the two visits above make Jan 1 and Jan 11 count 2.

What it teaches:

- **Watermarks.** Events can arrive late. The watermark (`withWatermark("event_time", "30 days")`) tells Spark
  how late an event may be and still count. Once the newest event time seen is 30 days past a window's end,
  Spark finalizes the window, drops its state, and ignores stragglers for it. Without a watermark, Spark would
  keep every window's state forever.
- **Streaming deduplication.** `dropDuplicatesWithinWatermark("id")` drops a repeated encounter id, remembering
  ids only as long as the watermark. Without it, running `pnpm produce` twice doubles every count.
- **Output modes.** `update` prints only windows that changed in this batch. `append` would print each window
  once, only after the watermark passes it (final but late). `complete` reprints everything every time.

This job has no checkpoint on purpose: every run starts from the beginning of the topic, so you can replay it
as often as you like. A production job would checkpoint, like `lake.scala`.

### Job 3: `risk.scala`, the batch risk score

Reads the whole Parquet lake, removes duplicate resources, and builds one row per patient:

| Column | From |
|---|---|
| `ed_visits_12m`, `inpatient_stays_12m` | Encounters in the 12 months before the newest event in the lake |
| `chronic_conditions` | Distinct Conditions whose name ends in "(disorder)", Synthea's marker for a diagnosis |
| `latest_a1c` | The most recent HbA1c, found with a window function (`row_number` per patient, newest first) |
| `risk_score` | ED visits x 3 + inpatient stays x 5 + chronic conditions + 4 if the latest HbA1c is over 7% |

It replaces the Postgres table `patient_risk`, prints the top 10, and exits. Open `patient_risk` in DBeaver to
see the full result. The score is a teaching example, not a clinical model.

What it teaches:

- **Batch and streaming over the same data.** The lake is filled by a stream and read by a batch job. This is
  the shape of most real data platforms, and the opening for the "lambda vs kappa architecture" discussion
  (drill 10).
- **Joins and window functions** across resource types, the work a per-event consumer cannot do.
- **Deduplication in batch.** `dropDuplicates("resource_type", "id")`. The job prints the row count before and
  after, so you can see what at-least-once delivery left in the lake.
- **Idempotent output.** `mode("overwrite")` replaces the whole table, so running the job twice gives the same
  result.

## Drills

Each drill is a question you might be asked in a system design interview. Do it, then answer the question out
loud.

1. **Consumer group rebalance.** Start a second `pnpm alerts` while `produce` runs. Both print their partition
   assignment, and the first gives up some partitions. Stop one with Ctrl-C and the other takes them all back.
   *What happens to in-flight messages during a rebalance? Why can't 4 consumers share 3 partitions?*

2. **Ordering and the key.** `care-gaps` keeps each patient's last HbA1c in memory and depends on the patient key.
   *What breaks if the key were the encounter id, or random? How would you keep per-patient ordering but spread
   one very large practice across partitions?*

3. **Lag and backpressure.** Run `pnpm produce --days-per-second 365` with only `sink` running, and watch the
   pg-sink lag in Kafka UI climb and drain. *How would you scale the sink? When does adding consumers stop
   helping?*

4. **Replay from the start.** Stop `care-gaps`, wait until the group shows as empty in Kafka UI (up to 30
   seconds), then reset its offsets:
   ```bash
   docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:19092 \
     --group care-gaps --reset-offsets --to-earliest --all-topics --execute
   ```
   Start it again and every gap is recomputed from history. *Why is replay the main reason to choose a log over a
   queue? What decides how far back you can replay?*

5. **Poison messages and the DLQ.** Run `pnpm produce --poison 3`. Each consumer that reads a bad message logs it
   and sends it to `fhir.dlq` instead of crashing. Open the DLQ in Kafka UI and read the headers. *Every group
   dead-letters the same message separately: is that what you want? Who reprocesses the DLQ, and how?*

6. **At-least-once and idempotency.** Run `pnpm produce` a second time. Every resource is sent again, but the
   Postgres row count does not change. *Where can duplicates come from even with one producer run? Why is an
   idempotent consumer cheaper than exactly-once?*

7. **More partitions.** Add partitions to a live topic:
   ```bash
   docker compose exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:19092 \
     --alter --topic fhir.Observation --partitions 6
   ```
   *Some patients now hash to a new partition. What does that do to `care-gaps` state and ordering, and how do
   teams avoid it?*

8. **Spark checkpoint restart.** Run `pnpm spark:lake`, let a few batches finish, stop it with Ctrl-C, and start
   it again. It carries on from its checkpoint and does not rewrite what it already wrote. Then stop it, delete
   both `.cache/checkpoints/lake` and `.cache/lake`, and start it again: it rebuilds the whole lake from Kafka.
   *What makes that rebuild possible, and what if Kafka's retention had already deleted the old messages? Why
   must the checkpoint and the output be deleted or kept together?*

9. **Watermarks and late data.** In `ed-windows.scala`, change the watermark from `"30 days"` to `"1 day"` and
   run it while `pnpm produce` replays. *Which visits stop counting? What is the trade-off between a long and a
   short watermark, in memory and in correctness?*

10. **Batch, stream, or both.** `care-gaps.ts` computes the latest HbA1c one event at a time; `risk.scala`
    computes it again from the lake. *If they disagree, which one is right? When would you keep both paths
    (lambda), and when would you run everything as a stream and replay the log to recompute (kappa)?*

## Connecting to Postgres

Postgres runs in Docker, mapped to port **5433** on your machine (not the default 5432, so it does not clash with
a local Postgres).

```
postgresql://fhir:fhir@localhost:5433/fhir
```

| Field | Value |
|---|---|
| Host | `localhost` |
| Port | `5433` |
| Database | `fhir` |
| Username | `fhir` |
| Password | `fhir` |

The sink creates `public.fhir_resource` the first time it runs. `pnpm spark:risk` creates `public.patient_risk`
(described in [Job 3](#job-3-riskscala-the-batch-risk-score)).

`fhir_resource`:

| Column | Holds |
|---|---|
| `type`, `id` | FHIR resource type and id; together the primary key the upsert relies on |
| `patient_id` | The patient the resource belongs to (the Kafka key) |
| `body` | The whole FHIR resource as `jsonb` |
| `kafka_offset` | Where the last write came from, e.g. `fhir.Encounter/p2@469` |
| `updated_at` | When the row was last written |

Example queries:

```sql
-- How much of each resource type arrived
select type, count(*) from fhir_resource group by 1 order by 2 desc;

-- Latest encounters, reading inside the JSON
select patient_id, body->'class'->>'code' as class, body->'period'->>'start' as start
from fhir_resource where type = 'Encounter' order by start desc limit 20;
```

From the command line: `docker compose exec postgres psql -U fhir`.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Error: write EPIPE` from `sink.ts` after "Replay done." | The commands were joined with `\|`, so each program's output was piped into the next. When `produce` exited, the sink's output had nowhere to go | Run each command in its own terminal tab. Kafka kept everything, so a restarted sink resumes where it stopped |
| A consumer prints nothing, and its partition assignment is `{}` | An older copy of it is still running in the same group and holds the partitions | Stop the old one (Ctrl-C in its tab, or `pkill -f src/sink.ts`) |
| `no bundles in .../.cache/fhir/` | No patients generated yet | `pnpm generate` |
| `Assignments can only be reset if the group ... is inactive` | A member of the group is still running, or stopped less than 30 seconds ago | Stop it and wait for the session to expire |
| `pnpm spark:risk` fails with "Path does not exist" | The lake is empty | Run `pnpm spark:lake` until its first batch finishes |
| A Spark job's port is already in use | The same job is already running in another tab | Stop the other one; each job has its own UI port (4040, 4041, 4042) |
| `risk.scala` reports twice as many lake rows as resources | `pnpm produce` ran twice, so Kafka holds two copies | Nothing; the job removes them (see drill 6 for where duplicates come from) |
| Restarted `care-gaps` prints no gaps | It resumed from its committed offset, past the messages that opened them | Reset its offsets (drill 4) |
| kafkajs `ERROR` lines at startup | Kafka is still electing its group coordinator, or two processes created the topics at once | Nothing; the client retries |

## What this leaves out

These are also good follow-up answers in an interview: "here is what I would add for production".

- **Replication.** One broker, so replication factor 1: lose the broker and you lose the data. Production runs three
  or more brokers with replication factor 3 and `min.insync.replicas=2`. To practise broker failure, extend
  `docker-compose.yml` to three KRaft brokers.
- **Durable state.** `care-gaps` keeps its state in memory and loses it on restart (drill 4 rebuilds it by
  replaying). A real service keeps it in a table or a state store such as Kafka Streams or Flink.
- **Schemas.** Messages are raw FHIR JSON. A real pipeline validates at the producer, with a schema registry or
  FHIR profile validation, so bad data is rejected before it reaches the log.
- **Security.** PLAINTEXT listeners, no auth. Real PHI needs TLS, SASL or mTLS, and ACLs per consumer group.
- **Spark packaging and cluster.** The jobs are scripts fed to `spark-shell`, running in local mode on one
  container. Production Spark jobs are compiled with sbt, submitted with `spark-submit` to a cluster (EMR,
  Dataproc, Databricks, Kubernetes), and write to object storage in a table format such as Delta or Iceberg,
  which adds transactions, schema evolution and compaction of small files.
- **Client library.** kafkajs is unmaintained (last release 2023). `@confluentinc/kafka-javascript` has the same
  API shape with librdkafka underneath.

Synthea data is synthetic; there is no real patient information here.

## Files

| File | What it does |
|---|---|
| [docker-compose.yml](docker-compose.yml) | Kafka (KRaft, one broker), Kafka UI, Postgres, and the Spark image (started only by the `spark:*` scripts) |
| [src/generate.ts](src/generate.ts) | Downloads Synthea and generates patients into `.cache/fhir/` |
| [src/events.ts](src/events.ts) | Pure logic: bundles to events, topic names, the alert and care-gap rules. No Kafka, so it is unit-tested |
| [src/kafka.ts](src/kafka.ts) | Kafka client, `ensureTopics()`, and `consume()` with the DLQ handling |
| [src/produce.ts](src/produce.ts) | The replay producer |
| [src/alerts.ts](src/alerts.ts) | The `adt-alerts` consumer |
| [src/care-gaps.ts](src/care-gaps.ts) | The `care-gaps` consumer |
| [src/sink.ts](src/sink.ts) | The `pg-sink` consumer |
| [src/events.test.ts](src/events.test.ts) | Unit tests for `events.ts` (`pnpm test`) |
| [spark/run.sh](spark/run.sh) | Feeds one Scala job file to `spark-shell` |
| [spark/lake.scala](spark/lake.scala) | Streaming: Kafka to the Parquet lake |
| [spark/ed-windows.scala](spark/ed-windows.scala) | Streaming: frequent ED utilizers in 30-day windows |
| [spark/risk.scala](spark/risk.scala) | Batch: lake to `patient_risk` in Postgres |
