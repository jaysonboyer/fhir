# One in-place app: integrating the demos, and skills as tools and lessons

Date: 2026-12-05. Status: design, awaiting approval.

## Intent

This repo is a learning repo whose lessons build on each other. Today it is a FHIR crash course
(`docs/01`–`10`) whose "Try it" steps each point at a small standalone demo in `apps/`, plus a separate
system-design demo (`kafka-pipeline` + `care-dashboard`) that no module links to.

The small demos already exist on the web; most of them were built by following those tutorials. Keeping
copies here adds nothing. Instead the repo should **cover the topics and point at working code in one larger
in-place demo app**, where every FHIR concept the course teaches is used for real against the same synthetic
patients.

Agent skills join the repo in three roles: tools that help build the app, lesson material in their own
right, and the way the app keeps growing after this work.

## Goals

- One system: Synthea → Kafka → Postgres is the data backbone; a FHIR server serves that data; `smart-auth`
  is its authorization server; `care-dashboard` plays the EHR.
- Every course module's "Try it" links the original web tutorial **and** the place in the app where the
  concept runs (file link plus how to see it working).
- The repo works after every PR: `pnpm test` passes and `pnpm demo` starts the system with every piece
  attached so far.
- Each PR is one lesson: one concept attached to the app, its docs module updated in the same PR.
- Skills are installed for building, taught in a module, and the repo owns skills for extending the app.

## Non-goals

- Production readiness. The app stays a toy on synthetic data; the existing "not HIPAA compliant" notice
  stays and covers the new agents too.
- A full FHIR server. The FHIR server implements what the course and the app's clients need (read, search on
  the parameters they use, conditional update, Bundle paging) and nothing more.
- Keeping standalone copies of tutorial demos in the repo.
- Life-sciences skills from Anthropic's announcement (Allotrope, scVI, Nextflow, trial protocols).

## Anti-goals (would be a failure even if it works)

- A lesson that cannot be found from the docs: code attached to the app with no module pointing at it.
- A big-bang branch where nothing runs until the end.
- A dead link in the course: a "Try it" pointing at a path that does not exist on `main`.
- Vendored third-party skills whose licence or updates we then own.

## Constraints

- pnpm + Turborepo monorepo, Node ≥ 22, TypeScript run directly by Node (`node src/server.ts`), Biome.
- Docker runs Kafka (`:9092`), Kafka UI (`:8080`) and Postgres (`:5433`) from
  `apps/kafka-pipeline/docker-compose.yml`. Synthea needs Java 17+.
- `fhir_resource (type, id, patient_id, body jsonb)` written by `kafka-pipeline/src/sink.ts` is the source
  of truth for clinical data. `care-dashboard` owns its own tables (`care_task`, `agent_audit`, …).
- `.werkmeister/services.yaml` registers services for Werkmeister workspaces and must track any app that is
  added, renamed or removed (`werkmeister registry sync` after editing).
- `scripts/demo.sh` (tmux, one pane per process) is the one-terminal entry point and must start each new
  process.
- Agents use `@anthropic-ai/claude-agent-sdk` on the developer's Claude Code sign-in.

## Approaches considered

- **A. Skills and spine first, then one piece per PR — chosen.** PR 1 installs the skill plugins and adds a
  repo skill for running the system; the FHIR server plus `smart-auth` follow as the spine; every other piece
  attaches in its own PR with its docs module updated. Small diffs, the repo works after each, and the skills
  help build everything after them.
- **B. One big restructure branch.** Reaches the end shape faster, but nothing runs between start and
  finish and the diff is too large to learn from. Rejected: works against "lessons build on each other".
- **C. Docs first, then build to fill.** The course outline is settled early, but the links are dead for the
  whole build. Rejected: violates the no-dead-links anti-goal.

Also rejected earlier in the conversation: a separate "capstone module 11" layered on top of unchanged
demos (keeps the duplicate toy demos the repo no longer wants), and git tags per step (course would depend on
git history; fixes would have to be carried through every tag).

## The target system

```
Synthea ─► kafka-pipeline producer ─┐
v2 ADT feed ─► v2-to-fhir ──────────┤
                                    ▼
                          Kafka fhir.* topics ─► validation ─► fhir.dlq (invalid)
                                    │
             ┌──────────────────────┼───────────────────────┬────────────────┐
             ▼                      ▼                       ▼                ▼
        pg-sink ─► Postgres    subscriptions          alerts / care-gaps   Spark lake/risk
                      │        (FHIR notifications)
                      ▼
               FHIR server (/fhir) ◄── protected by smart-auth (SMART + OIDC)
                      ▲      ▲      ▲
   care-dashboard (the "EHR")  smart-app        bulk-export ─► sql-on-fhir
     ├─ clinician sign-in via smart-auth (OIDC)
     ├─ "Launch app" → EHR launch of smart-app for the open patient
     ├─ CDS Hooks: patient-view, order-select, order-sign → cds-services
     │                                    └─ prior-auth agent (payer side)
     └─ care agent / chat agent read FHIR as a backend-services client
```

## What happens to each existing app (decided)

| App | Fate |
|---|---|
| `kafka-pipeline` | Stays; the data backbone. |
| `care-dashboard` | Stays; becomes the EHR. |
| `smart-auth` | Becomes the system's authorization server. Hard-coded resources and launch context go; launch context comes from the dashboard. |
| `smart-app` | Becomes the third-party app the dashboard launches, against `smart-auth` instead of the public launcher. |
| `cds-services` | Becomes the CDS Hooks service the dashboard calls; reads real data. |
| `subscriptions` | Fed by Kafka; sends FHIR Subscription notifications. |
| `bulk-export` | Exports from the FHIR server's data. |
| `sql-on-fhir` | Runs its views over the bulk export's NDJSON. |
| `rest-semantics` | Its read/search/conditional-update behaviour moves into the new FHIR server; the app is removed. |
| `v2-to-fhir` | A second producer: HL7 v2 ADT messages converted to FHIR and published to Kafka. |
| `validation` | A pipeline stage; invalid resources go to the existing dead-letter queue. |
| `cerner-smart-app` | Stays as the vendor-sandbox app (Oracle Health code console). Changed 2026-12-09; was "Removed". |
| `cds-services-java` | Removed; docs link the Cerner CDS Services tutorial. |

## Skills (decided)

Three roles, all in scope:

1. **Installed for building.** `anthropics/healthcare` (plugin `healthcare@healthcare`; FHIR developer and
   prior-auth review skills) and PhenoML's `fhir-software` skill (FHIR Shorthand / SUSHI / IG authoring),
   enabled through the repo's `.claude/settings.json` so a fresh clone gets them. Installed, not copied.
2. **Lesson material.** A course module on how a skill packages FHIR know-how for an agent: read the
   installed skills, then see the app's own agents load skills (prior-auth review on the payer side of
   `order-sign`).
3. **Repo-owned skills for extending the app.** At minimum: *run and check the system*, and *add a resource
   type end to end* (producer → topic → sink → FHIR server → dashboard). Each new piece attached in a later PR
   should leave its "how to extend this" knowledge in a repo skill when that knowledge is not obvious.

## Build order (the lessons)

Each step is one PR, ships its code, tests and docs update together, and leaves `pnpm test` and
`pnpm demo` working.

| # | PR | Builds on | Docs module touched |
|---|---|---|---|
| 0 | Install the two skill plugins; repo skill *run and check the system*; course links `kafka-pipeline` and `care-dashboard` for the first time | — | README, 08 |
| 1 | FHIR server over `fhir_resource` (read, search, paging, conditional update from `rest-semantics`); remove `rest-semantics` | 0 | 03 |
| 2 | `smart-auth` protects the FHIR server; scopes and patient compartment enforced on real data | 1 | 05 |
| 3 | Dashboard signs clinicians in through `smart-auth` (OIDC, `fhirUser`); approvals in `agent_audit` record who | 2 | 05 |
| 4 | Dashboard launches `smart-app` (EHR launch with the open patient); keep `cerner-smart-app` as the vendor-sandbox app | 2 | 05, 10 |
| 5 | Dashboard calls `cds-services` on patient-view; HbA1c care-gap rule shared with the pipeline; remove `cds-services-java` | 1 | 06, 10 |
| 6 | `validation` as a pipeline stage to the DLQ; FSH profile with SUSHI (PhenoML skill) | 0 | 04 |
| 7 | `v2-to-fhir` as a second producer | 0 | 01, 08 |
| 8 | `subscriptions` fed by Kafka | 1 | 06 |
| 9 | `bulk-export` from the FHIR server; `sql-on-fhir` over its output | 1, 2 | 06 |
| 10 | Agents read FHIR as a SMART backend-services client (`system/*.rs`) instead of SQL | 2 | 05, 10 |
| 11 | Prior auth on `order-sign`: a card now, an async payer-side review agent using the prior-auth skill; new skills module | 5, 10 | new module |
| 12 | Repo skill *add a resource type end to end* | 1 | skills module |

Steps 6–9 depend only on earlier spine steps and can be reordered.

## Docs shape after the work

Each module keeps **Concepts** and **Check yourself**. **Read a real example** draws from the app's real
(synthetic) data where possible. **Try it** becomes: the original web tutorial link, then the app file(s) and
the command or click that shows the concept working.

## Decided after the builder check (Jay)

- **FHIR server writes go through Kafka.** A create or conditional update is published to the resource's
  `fhir.*` topic; `pg-sink` stays the only writer of `fhir_resource`, so every consumer (alerts, care-gaps,
  subscriptions, Spark) sees API writes. A read right after a write may briefly return the old version.
  Module 3 teaches this eventual consistency next to conditional update. Prior-auth and agent writes take the
  same path.
- **Prior auth is small.** `order-sign` returns a card ("prior auth likely needed") inside the hook's response
  time; the payer-side agent, using the prior-auth review skill, reviews the request asynchronously and its
  result appears in the dashboard the way care tasks do. No separate payer service and no Claim/ClaimResponse
  exchange; a Da Vinci-shaped flow may be a later lesson.

## Calls made after the builder check

Marked as Claude's calls, for Jay to confirm or overturn:

- **Validation is a side consumer, not an inline stage.** It reads `fhir.*` and copies invalid resources to
  `fhir.dlq`, so topics and producers stay as they are. Invalid resources still reach Postgres. Module 4 says
  so and explains the inline alternative (a raw topic, then validate, then the validated topics).
- **The dashboard keeps reading Postgres with SQL.** A real EHR reads its own database; FHIR is its external
  API, used by third-party apps (smart-app) and by the agents from step 10. Module 8 names this split.
- ~~**`pnpm test` does not need Docker.**~~ Overturned by Jay, 2026-12-06: tests may need the running
  system (`pnpm demo`'s stack). Unit tests still use in-memory data where that is enough; a test that is only
  meaningful against the real system (for example a browser walking the dashboard's EHR launch) runs against it.
- **PhenoML's skill installs as a plugin.** Its README installs it from a marketplace:
  `/plugin marketplace add TopologyHealth/ClaudeFHIRSkill`, then `fhir-developer-skills@ClaudeFHIRSkill`.
  PR 0 confirms which org is canonical (TopologyHealth or PhenoML) before writing it into
  `.claude/settings.json`.

## Left to the builder

- FHIR server: where it lives (new `apps/fhir-server` vs inside `smart-auth`), its port, and which search
  parameters to support beyond what the clients call.
- How `smart-auth` registers more than one client (smart-app, dashboard, agent backend client).
- Whether the shared HbA1c rule lives in a small `packages/` module or is called over HTTP.
- Test strategy per step, consistent with the existing `node --test` and Playwright setup.
- Naming and wording of the new skills module and repo skills.
