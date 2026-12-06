---
name: run-the-system
description: Use when starting, stopping or checking the whole fhir demo system (Kafka, Postgres, pipeline consumers, FHIR server, smart-auth, care-dashboard), or when a piece of it is not showing data.
---

# Run and check the system

The in-place app is one system: Synthea patients replayed through Kafka, written to Postgres, and read by the
care-team dashboard and its Claude agents. This skill starts it, checks each part, and stops it. Run every
command from the repo root unless it says otherwise.

## What has to be installed

- Docker, running. Kafka, Kafka UI, Postgres and Spark run in containers.
- Java 17+, for Synthea.
- tmux: `brew install tmux`.
- Claude Code installed and signed in (`claude`, then `/login`), for the dashboard's two agents.
- `pnpm install` once.

## First time only: generate patients

```bash
cd apps/kafka-pipeline && pnpm generate
```

Expected: `apps/kafka-pipeline/.cache/fhir/` holds one JSON bundle per patient.

## Start

```bash
pnpm demo
```

It starts Kafka, Kafka UI and Postgres, then opens tmux session `fhir-demo` with one titled pane per process:

| Window | Pane | What it does |
|---|---|---|
| demo | sink | Kafka → Postgres `fhir_resource` (consumer group `pg-sink`) |
| demo | alerts | ED visits and admissions (`adt-alerts`) |
| demo | care-gaps | HbA1c over 7% (`care-gaps`) |
| demo | care-agent | Claude drafts a care task per alert |
| demo | dashboard | care-dashboard on http://localhost:3006 |
| demo | smart-auth | SMART authorization server and the gateway to the FHIR server, http://localhost:3005 |
| demo | fhir-server | FHIR R4 API over Postgres on http://127.0.0.1:3007/fhir; writes go to Kafka |
| demo | producer | `pnpm produce` is typed but not run: press Enter to replay the patients |
| spark | lake, ed-windows | streaming jobs (Spark UIs on :4040, :4041) |
| spark | risk | batch job, typed: press Enter once the lake has its first batch (UI :4042) |

`pnpm demo` attaches to the session. If it is already running, it attaches to the running one.

## Check each part

Each check is a command and the output that means that part works.

1. **Containers.** `cd apps/kafka-pipeline && docker compose ps`: `kafka`, `kafka-ui` and `postgres` are
   `running`.
2. **Topics.** Kafka UI at http://localhost:8080 lists `fhir.Patient`, `fhir.Encounter`, `fhir.Observation`,
   `fhir.Condition`, `fhir.MedicationRequest`, `fhir.Procedure`, `fhir.Immunization`, `fhir.Claim`,
   `fhir.dlq` and `care.tasks`.
3. **Postgres has the replay.** After pressing Enter in the producer pane:
   `psql postgres://fhir:fhir@localhost:5433/fhir -c "select type, count(*) from fhir_resource group by 1"`
   returns one row per resource type, `Patient` matching the number of bundles in `.cache/fhir/`.
4. **Dashboard.** http://localhost:3006 sends you to smart-auth's sign-in page; pick a clinician and you land on
   the population dashboard with their name in the nav. `curl -s -o /dev/null -w '%{http_code} %{redirect_url}' localhost:3006`
   prints `307 http://localhost:3006/auth/login?returnTo=%2F`. A `502` from `/auth/login` means smart-auth is down.
5. **FHIR server.** `curl -s '127.0.0.1:3007/fhir/Patient?_count=1' | jq .total` prints the number of
   patients (more than 0 after a replay). A `500` means Postgres is not reachable; check the containers.
6. **SMART launch.** `pnpm --filter smart-auth demo` walks an EHR launch for the first patient and ends with
   `GET Patient/<id> 200` after the refresh. An error at the start means fhir-server is down or has no patients.

If a check fails, look at that part's pane first: every process logs there.

## Stop

```bash
pnpm demo:stop
```

That ends every process in the tmux session. The containers keep running; stop them and drop their data with
`cd apps/kafka-pipeline && pnpm down`.

## Later pieces

Each piece that joins the system adds its pane to `scripts/demo.sh`, a row to the table under Start, and its
check under "Check each part", in the same change.
