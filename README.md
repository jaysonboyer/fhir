# fhir

Playground for learning to build SMART on FHIR apps and CDS Hooks services.
pnpm + Turborepo monorepo; set up for [Werkmeister](../werkmeister) workspaces.

| App | What it is | Tutorial it follows |
|---|---|---|
| [apps/smart-app](apps/smart-app) | Browser app that does a SMART EHR launch and reads the patient's data | SMART JS tutorial |
| [apps/cerner-smart-app](apps/cerner-smart-app) | The Cerner tutorial's app: patient table plus latest height, BP, LDL, HDL; EHR and standalone patient launch | Cerner SMART tutorial |
| [apps/cds-services](apps/cds-services) | CDS Hooks service that returns cards to an EHR | Cerner CDS Services tutorial |
| [apps/cds-services-java](apps/cds-services-java) | The same CDS Hooks service in Java / Spring Boot (needs JDK 25) | Cerner CDS Services tutorial |
| [apps/bulk-export](apps/bulk-export), [apps/subscriptions](apps/subscriptions), [apps/v2-to-fhir](apps/v2-to-fhir), [apps/validation](apps/validation), [apps/sql-on-fhir](apps/sql-on-fhir) | Small demos of common FHIR patterns; see [Crash course demos](#crash-course-demos) | Crash course |
| [apps/smart-auth](apps/smart-auth) | SMART App Launch authorization server for the system, and the gateway in front of fhir-server: scopes and the launch patient's compartment on real data | System design practice |
| [apps/fhir-server](apps/fhir-server) | FHIR R4 server over kafka-pipeline's Postgres data: read, search with paging, conditional create and update; writes go through Kafka | System design practice |
| [apps/kafka-pipeline](apps/kafka-pipeline) | Synthea patients replayed through Kafka: ADT alerts, care gaps, Postgres sink, DLQ; Spark (Scala) data lake, windowed streaming and a batch risk score; with drills | System design practice |
| [apps/care-dashboard](apps/care-dashboard) | Next.js 16 / React 19 care-team app over kafka-pipeline's data: population dashboard, patient records, alerts inbox, live Kafka feed, plus Claude agents (patient chat, Kafka-triggered task drafting with human approval) | System design practice |

## Run it

```bash
pnpm install
pnpm dev     # smart-app on :5173, cerner-smart-app on :5174, cds-services on :3000, cds-services-java on :3001,
             # bulk-export on :3002, subscriptions on :3003,
             # smart-auth on :3005, care-dashboard on :3006 and fhir-server on :3007
             # (both need kafka-pipeline's data)
pnpm test
```

Or as a Werkmeister workspace (`werkmeister workspace new`, services `smart-app`, `cerner-smart-app`,
`cds-services`, `cds-services-java`), each served at `https://<service>.local.sandbox.com`. The fragment is
[.werkmeister/services.yaml](.werkmeister/services.yaml); after editing it run
`werkmeister registry sync`.

## The Kafka, Spark and agents system

Two apps that run together as one system-design demo: a healthcare event pipeline, the analytics on top of it, and
a care-team app with Claude agents reacting to the same events. Every patient is synthetic (Synthea).

```mermaid
flowchart LR
    SY["Synthea<br/>synthetic patients"] --> PR["produce.ts"]
    PR --> K["Kafka<br/>fhir.* topics,<br/>keyed by patient"]
    K --> AL["alerts<br/>ED visits, admissions"]
    K --> CG["care-gaps<br/>HbA1c over 7%"]
    K --> SK["sink"] --> PG[("Postgres")]
    K --> SL["Spark lake<br/>streaming"] --> LK[("Parquet lake")] --> SR["Spark risk<br/>batch"] --> PG
    K --> SE["Spark ed-windows<br/>streaming"]
    K --> CA["care agent<br/>Claude"] --> CT[("care_task<br/>proposed")]
    CA -- "care.tasks" --> K
    PG --> UI["care-dashboard<br/>Next.js + React 19"]
    CT --> UI
    K -- "live feed (SSE)" --> UI
    UI -- "patient chat" --> CH["chat agent<br/>Claude"]
```

| Part | Where | Read more |
|---|---|---|
| Producer, topics, consumer groups, the dead-letter queue, Postgres sink | `apps/kafka-pipeline` | [kafka-pipeline README](apps/kafka-pipeline/README.md) |
| Spark (Scala): the Parquet lake, ED-visit windows, the risk score | `apps/kafka-pipeline/spark` | [Analytics with Spark](apps/kafka-pipeline/README.md#analytics-with-spark) |
| Dashboard: population, patient records, alerts, live feed | `apps/care-dashboard` | [care-dashboard README](apps/care-dashboard/README.md) |
| Claude agents: patient chat, task drafting with human approval | `apps/care-dashboard/src/lib/agent` | [The AI agents](apps/care-dashboard/README.md#the-ai-agents) |
| One-terminal demo | `scripts/demo.sh` | below |

To start, check and stop the system, see the [run-the-system skill](.claude/skills/run-the-system/SKILL.md). The
[design doc](docs/superpowers/specs/2026-12-05-integrated-app-design.md) says how the other apps in this repo join
it, one lesson at a time.

### What it needs

- Docker (Kafka, Kafka UI, Postgres and Spark all run in containers)
- Java 17+, for Synthea, and the patients generated once: `cd apps/kafka-pipeline && pnpm generate`
- tmux, for the one-terminal demo: `brew install tmux`
- Claude Code installed and signed in (`claude`, then `/login`), for the two agents

> **Demo only.** The agents use `@anthropic-ai/claude-agent-sdk` on the developer's Claude Code sign-in, which has
> no Business Associate Agreement and is **not HIPAA compliant**. A production deployment would use the Anthropic
> API SDK (`@anthropic-ai/sdk`) with API access under a BAA and zero data retention. See
> [Which SDK, and why](apps/care-dashboard/README.md#the-ai-agents).

### Run it in one terminal

```bash
brew install tmux           # once
pnpm demo                   # starts Docker, then a tmux session with a pane per process
pnpm demo:stop              # ends every process in it
```

Two windows. **demo** (window 0) has the services:

```text
+------------------------------+------------------------------+
| sink: Kafka -> Postgres      | alerts: ED visits, admissions|
+------------------------------+------------------------------+
| care-gaps: HbA1c over 7%     | care-agent: Claude drafts    |
+------------------------------+------------------------------+
| dashboard: localhost:3006    | producer: press Enter        |
+------------------------------+------------------------------+
```

**spark** (window 1) has the Spark jobs:

```text
+------------------------------+------------------------------+
| spark lake (UI :4040)        | spark ed-windows (UI :4041)  |
+------------------------------+------------------------------+
| spark risk: press Enter once the lake has a batch (:4042)   |
+-------------------------------------------------------------+
```

The producer pane has `pnpm produce` already typed: press Enter there to replay the patients and watch the events
fan out across the services and both streaming Spark jobs. `spark:risk` is typed but not run, because it reads the
lake: once the lake pane logs its first batch, press Enter in the risk pane, then refresh the dashboard for the
risk scores.

`Ctrl-b n` / `Ctrl-b p` switch windows (or `Ctrl-b 0` and `Ctrl-b 1`). Click a pane to focus it and scroll its log
with the mouse wheel; `Ctrl-b z` zooms one pane to full screen and back; `Ctrl-b d` detaches and `pnpm demo`
reattaches. Needs the Synthea data once (`pnpm generate` in kafka-pipeline) and Claude Code signed in for the care
agent. The first Spark run pulls the `apache/spark` image, so it takes a minute or two to start.

### Each process on its own

The same processes without tmux, one terminal tab each (never joined with `|`):

| Tab | Directory | Command | Shows |
|---|---|---|---|
| 1 | `apps/kafka-pipeline` | `pnpm up` | Starts Kafka (:9092), Kafka UI (http://localhost:8080), Postgres (:5433); returns |
| 2 | `apps/kafka-pipeline` | `pnpm sink` | Every resource upserted into Postgres |
| 3 | `apps/kafka-pipeline` | `pnpm alerts` | ED visits and admissions |
| 4 | `apps/kafka-pipeline` | `pnpm care-gaps` | `GAP OPENED` / `GAP CLOSED` as HbA1c crosses 7% |
| 5 | `apps/care-dashboard` | `pnpm care-agent` | Each Claude run, the task it drafted, its tokens |
| 6 | `apps/care-dashboard` | `pnpm dev` | The dashboard on http://localhost:3006 |
| 7 | `apps/kafka-pipeline` | `pnpm spark:lake` | Streaming micro-batches into the lake (UI :4040) |
| 8 | `apps/kafka-pipeline` | `pnpm spark:ed-windows` | Patients with 2+ ED visits in 30 days (UI :4041) |
| 9 | `apps/kafka-pipeline` | `pnpm produce` | The replay itself: start it last |
| 10 | `apps/kafka-pipeline` | `pnpm spark:risk` | Once the lake has a batch: risk scores into Postgres, then exits |

`pnpm down` in kafka-pipeline stops the containers and deletes the Kafka and Postgres data; the generated patients
stay.

### A walkthrough for presenting it

1. **Start** with `pnpm demo`. Show the two windows: six services, three Spark jobs, all idle and waiting.
2. **Replay.** Press Enter in the producer pane. Events fan out: the sink counts up, alerts print, care gaps open
   and close. Each consumer group reads every event independently.
3. **Kafka UI** (http://localhost:8080): topics and partitions, then each consumer group's lag draining.
4. **Ordering.** A patient's events are keyed by patient id, so they land on one partition, in order. That is why
   `care-gaps` can keep state per patient.
5. **Spark** (`Ctrl-b 1`). The lake writes micro-batches; ed-windows finds frequent ED users with a watermark.
   Press Enter in the risk pane, then refresh the dashboard: the risk histogram and highest-risk list fill in.
6. **Dashboard** (http://localhost:3006): the population view, a patient record streaming in section by section,
   the live feed on the right.
7. **The care agent.** Back on window 0, the care-agent pane shows Claude reviewing each recent ED visit or
   admission and drafting a task. The tasks appear on the Alerts page as proposals; approve one.
8. **The chat agent.** On a patient record, ask "Why is the risk score what it is?" and watch the tool calls.
9. **Close on the design:** at-least-once delivery with idempotent writes, the dead-letter queue, least-privilege
   agent tools bound to one patient, an audit row per tool call, a person approving every task, and what changes
   for production (the SDK, a BAA, auth, scale). Each app README ends with a "What this leaves out" section.

## Interview crash course

[docs/](docs/README.md) is a seven-day study plan for a FHIR technical
interview, aimed at an experienced engineer: concepts, worked examples, a question bank,
a mock interview, and a module on running SMART apps and CDS services in production
with a coding track that extends the apps below.

## Learning path

Docs hub: https://docs.smarthealthit.org/

### 1. SMART app launch — [SMART JS tutorial](https://docs.smarthealthit.org/tutorials/javascript/)

`apps/smart-app` is where this tutorial ends up. Read the two files in order:

1. [src/launch.ts](apps/smart-app/src/launch.ts) — the EHR opens `launch.html?iss=…&launch=…`;
   `FHIR.oauth2.authorize()` finds the server's OAuth endpoints and redirects to log in.
2. [src/app.ts](apps/smart-app/src/app.ts) — OAuth redirects back to `index.html?code=…`;
   `FHIR.oauth2.ready()` gets the token, then the app reads FHIR resources.

Try it: run `pnpm dev`, open https://launch.smarthealthit.org, set **App Launch URL** to
`http://localhost:5173/launch.html`, click **Launch**, pick a patient.

Exercises:
- Open devtools > Network and follow the redirects: `.well-known/smart-configuration`,
  `authorize`, `token`. Decode the `id_token` at jwt.io.
- Add the patient's latest blood pressure (`Observation?code=http://loinc.org|85354-9`).
- Change `scope` to drop `patient/*.read` and see what fails.
- Switch the launcher to **Provider Standalone Launch** and launch with
  `launch.html?iss=<the launcher's FHIR URL>`.

### 2. A real EHR sandbox — [Cerner SMART tutorial](https://engineering.cerner.com/smart-on-fhir-tutorial/)

Same flow against Oracle Health (Cerner), in its own app. Everything (tutorial-to-code map, code
console registration, running against Cerner, exercises) is in
[apps/cerner-smart-app/README.md](apps/cerner-smart-app/README.md).

### 3. CDS Hooks — [Cerner CDS Services tutorial](https://github.com/cerner/cds-services-tutorial)

`apps/cds-services` implements the tutorial's `patient-greeting` service with plain
`node:http`: [src/server.ts](apps/cds-services/src/server.ts).

Try it: `pnpm dev`, open https://sandbox.cds-hooks.org, **Settings > Add CDS Services**,
enter `http://localhost:3000/cds-services`. The Patient View shows a "Hello …" card.

[apps/cds-services-java](apps/cds-services-java/src/main/java/dev/fhirplayground/cds/CdsServicesApplication.java)
is a line-for-line Spring Boot port; read it next to `server.ts`. Use
`http://localhost:3001/cds-services` in the sandbox to try it.

Exercises:
- Add the tutorial's second service, on the `order-select` hook, that echoes the selected medication.
- Return a card with a `suggestions` action or an app `links` entry that launches `smart-app`.

### Crash course demos

Self-contained demos for the [crash course](docs/README.md). No network needed (except
`validation`). Servers are fake, in-memory FHIR servers; each client prints every step. Start the server
with `pnpm --filter <app> dev`, then run `pnpm --filter <app> demo` in a second terminal. Apps without a
server only need `demo`.

| App | Module | Shows |
|---|---|---|
| `v2-to-fhir` (no server) | 1, 8 | HL7 v2 ORU message to a FHIR transaction Bundle, local codes to LOINC |
| `validation` (no server) | 4 | Official HL7 validator on a good and a bad US Core Patient (needs Java; downloads ~200 MB) |
| `bulk-export` | 5, 6 | SMART Backend Services token, then Group `$export`: poll, manifest, NDJSON, cleanup |
| `subscriptions` | 6 | R4 criteria `rest-hook` (`demo`) and R5 Backport topic-based (`demo:topic`) notifications |
| `sql-on-fhir` (no server) | 6 | ViewDefinitions flattening bulk NDJSON into tables |

### 4. Your own SMART server — [Server quick start](https://docs.smarthealthit.org/tutorials/server-quick-start/)

Not wired up yet. Next step once 1–3 make sense: run a SMART-enabled FHIR server locally
(the SMART launcher in Docker) instead of the hosted one.
