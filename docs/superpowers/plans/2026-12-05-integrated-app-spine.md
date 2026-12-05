# Integrated app, part 1: skills and the spine — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build steps 0–2 of the design: install the skills, add the repo's first skill, serve the pipeline's
data as FHIR (reads from Postgres, writes through Kafka), and put `smart-auth` in front of it.

**Architecture:** A new `apps/fhir-server` serves `/fhir` from `fhir_resource` behind a small `Store`
interface (Postgres in the app, in-memory in tests); writes are published to the resource's `fhir.*` topic and
reach Postgres through the existing `pg-sink`. `smart-auth` keeps its SMART endpoints and becomes the gateway:
its `/fhir` checks the token's scopes and patient compartment, then forwards to `fhir-server`, which listens on
localhost only. `rest-semantics` is removed once its read/search/conditional-update lessons live in
`fhir-server`.

**Tech Stack:** Node ≥ 22 running TypeScript directly, `node:http`, `node:test`, `pg`, `kafkajs` (through
`kafka-pipeline/src/kafka.ts`), pnpm workspaces, Turborepo, Biome.

**Spec:** [docs/superpowers/specs/2026-12-05-integrated-app-design.md](../specs/2026-12-05-integrated-app-design.md)

**Scope:** This plan covers the spec's build steps 0, 1 and 2 only. Steps 3–12 each get their own plan when
they start, written against the interfaces this plan produces. Each task below is one PR-sized commit series;
tasks 1–3 are spec step 0, task 4 is step 1, task 5 is step 2.

**Prerequisite (Jay, before Task 1):** `apps/kafka-pipeline`, `apps/care-dashboard`, `scripts/demo.sh` and
the README/package.json edits are uncommitted on `main`. Commit them to `main` first and rebase
`jayboyer/integrated-app` on it; every task here builds on them.

## Global Constraints

- pnpm + Turborepo monorepo, Node ≥ 22, TypeScript run directly by Node (`node src/server.ts`), Biome.
- `fhir_resource (type, id, patient_id, body jsonb)` written by `kafka-pipeline/src/sink.ts` is the source of
  truth; `pg-sink` stays its only writer.
- FHIR server writes are published to the resource's `fhir.*` topic, keyed by patient id.
- `pnpm test` does not need Docker. Tests that need Postgres or Kafka go under `pnpm test:integration`.
- The repo works after every PR: `pnpm test` passes and `pnpm demo` starts every piece attached so far.
- Every PR updates the docs module it touches in the same PR; no "Try it" links to a path absent on the branch.
- `.werkmeister/services.yaml` tracks any app added or removed (`werkmeister registry sync` after editing).
- Skills are installed through `.claude/settings.json`, never copied into the repo.
- New `shortcut:` comments follow the repo's form: `shortcut: <the limit>, <when to upgrade>`.

## Review Focus

1. **A token for patient A searching without `patient=`** — expect only A's compartment, fetched by the
   gateway adding `patient=A` upstream, never "fetch everything then filter". Test in Task 5.
2. **A write for a resource with no patient reference** (e.g. `Practitioner`) or a type not in `TOPICS` —
   expect `422` with an OperationOutcome, nothing published. Test in Task 4.
3. **Kafka unreachable during a write** — expect `503` OperationOutcome within a few seconds, not a hung
   request. Test in Task 4 with a publish function that rejects.
4. **`_count` of `0`, negative, non-numeric or `10000`** — expect it clamped to 1..100, default 20. Test in
   Task 4.
5. **Read right after a write** — returns the previous version until the sink catches up; documented, not a
   bug. Test in Task 4 pins it so nobody "fixes" it into a second writer.

---

### Task 1: Install the two skill plugins

**Files:**
- Create: `.claude/settings.json`

**Interfaces:**
- Produces: a project setting a fresh clone picks up; nothing in code.

- [ ] **Step 1: Find the marketplace names.** Read `.claude-plugin/marketplace.json` in
  `github.com/anthropics/healthcare` and in `github.com/TopologyHealth/ClaudeFHIRSkill` (and
  `github.com/PhenoML/ClaudeFHIRSkill`; if both exist, use the one the other redirects to or that has the
  latest commit). Record each marketplace's `name` and the plugin name inside it. Expected: `healthcare` /
  `healthcare`, and `fhir-developer-skills` for the second. Also read each repo's LICENSE and note it.

- [ ] **Step 2: Write `.claude/settings.json`** with `extraKnownMarketplaces` (each a
  `{ "source": { "source": "github", "repo": "<org>/<repo>" } }`) and `enabledPlugins` set to `true` for
  `healthcare@<marketplace>` and `fhir-developer-skills@<marketplace>`, names from Step 1.

- [ ] **Step 3: Verify.** In a new Claude Code session in the repo, accept the marketplace trust prompt, then
  run `/plugin`. Expected: both plugins listed as enabled; `/skills` (or the skill list) shows the FHIR
  developer, prior-auth review and `fhir-software` skills.

- [ ] **Step 4: Commit**

```bash
git add .claude/settings.json
git commit -m "chore: install the healthcare and FHIR software skill plugins for this repo"
```

### Task 2: Repo skill — run and check the system

**Files:**
- Create: `.claude/skills/run-the-system/SKILL.md`

**Interfaces:**
- Consumes: `pnpm demo`, `pnpm demo:stop`, `apps/kafka-pipeline` scripts, `scripts/demo.sh`.
- Produces: skill `run-the-system`, which later plans extend each time a process joins `demo.sh`.

- [ ] **Step 1: Write the skill.** Frontmatter `name: run-the-system`, description: "Use when starting,
  stopping or checking the whole fhir demo system (Kafka, Postgres, pipeline consumers, FHIR server,
  smart-auth, care-dashboard), or when a piece of it is not showing data." Body, in this order: what needs
  to be installed (Docker, Java 17+, tmux, Claude Code signed in); first-time `pnpm generate`; `pnpm demo`
  and what each pane is; the checks, each a command and its expected output: `docker compose ps` in
  `apps/kafka-pipeline` shows kafka, kafka-ui, postgres up; Kafka UI at `http://localhost:8080` lists the
  `fhir.*` topics; `psql postgres://fhir:fhir@localhost:5433/fhir -c "select type, count(*) from fhir_resource group by 1"`
  returns rows after a replay; `http://localhost:3006` shows the dashboard; `pnpm demo:stop` to end.
  Leave a "Later pieces" heading that says each new process adds its pane and its check here.

- [ ] **Step 2: Verify.** Run `pnpm demo`, follow the skill's checks one by one, `pnpm demo:stop`.
  Expected: every check matches its stated output. Fix the skill where it does not.

- [ ] **Step 3: Commit**

```bash
git add .claude/skills/run-the-system/SKILL.md
git commit -m "feat(skills): add a repo skill to run and check the demo system"
```

### Task 3: The course links the system for the first time

**Files:**
- Modify: `docs/README.md` (module table intro and "How each module is built")
- Modify: `docs/08-architecture-and-design.md` (add a section)
- Modify: `README.md` ("The Kafka, Spark and agents system")

**Interfaces:**
- Consumes: Task 2's skill name.

- [ ] **Step 1: `docs/README.md`.** State the new shape in "How each module is built": **Try it** gives the
  original web tutorial link, then the place in this repo's app where the concept runs. Add one paragraph
  saying the app is `kafka-pipeline` + `care-dashboard` growing into one system, with a link to the design doc
  and to `.claude/skills/run-the-system/SKILL.md`, and that the installed skills are listed in
  `.claude/settings.json`. Do not rewrite other modules' Try it sections yet; each later step does its own.

- [ ] **Step 2: `docs/08-architecture-and-design.md`.** Add a section "The system in this repo" that uses
  `kafka-pipeline` and `care-dashboard` as the worked example: topics keyed by patient, consumer groups, the
  dead-letter queue, upsert sink, and the split the spec decided — the EHR (dashboard) reads its own database,
  FHIR is the API for outside apps and agents. Link the files.

- [ ] **Step 3: `README.md`.** Add one line under the system section pointing at the skill and the design
  doc.

- [ ] **Step 4: Verify.** Run `pnpm lint` and check every new relative link resolves:
  `grep -o '](\.\./[^)]*)' docs/08-architecture-and-design.md docs/README.md` and `ls` each path.
  Expected: lint passes, every path exists.

- [ ] **Step 5: Commit**

```bash
git add docs/README.md docs/08-architecture-and-design.md README.md
git commit -m "docs: link the course to the in-place app and its run skill"
```

### Task 4: FHIR server over the pipeline's data; remove rest-semantics

**Files:**
- Create: `apps/fhir-server/package.json`, `apps/fhir-server/tsconfig.json` (copy `apps/smart-auth`'s, add
  `"kafka-pipeline": "workspace:*"` and `pg`, `@types/pg` to package.json)
- Create: `apps/fhir-server/src/store.ts` — the `Store` interface, `memoryStore`, `pgStore`
- Create: `apps/fhir-server/src/server.ts` — `createHandler`, the `import.meta.main` entry
- Create: `apps/fhir-server/src/server.test.ts`
- Create: `apps/fhir-server/src/store.integration.test.ts`
- Create: `apps/fhir-server/README.md`
- Delete: `apps/rest-semantics/`
- Modify: `docs/03-rest-api-and-search.md` (the Try it that points at `apps/rest-semantics`, line ~398)
- Modify: `README.md` (app table, `pnpm dev` port list), `scripts/demo.sh` (one pane),
  `.werkmeister/services.yaml` (add `fhir-server`, remove `rest-semantics` if present),
  `.claude/skills/run-the-system/SKILL.md` (pane and check)
- Modify: root `package.json` — add `"test:integration": "turbo run test:integration"`; `turbo.json` — add a
  `test:integration` task with `"cache": false`

**Interfaces:**
- Consumes: `newProducer()`, `TOPICS` from `kafka-pipeline/src/kafka.ts` and `kafka-pipeline/src/events.ts`;
  `patientId(r: R): string | undefined` from `events.ts`.
- Produces (used by Task 5 and later plans):
  - `type Resource = { resourceType: string; id: string; meta?: { versionId?: string }; [k: string]: unknown }`
  - `interface Store { read(type: string, id: string): Promise<Resource | undefined>; search(type: string, q: { patient?: string; id?: string; count: number; offset: number }): Promise<{ total: number; resources: Resource[] }>; publish(resource: Resource): Promise<void> }`
  - `memoryStore(seed?: Resource[], opts?: { applyWrites?: boolean }): Store & { published: Resource[] }` —
    `publish` appends to `published`, and changes what reads return only with `applyWrites: true`; the
    default leaves reads unchanged so tests can pin read-after-write staleness.
  - `pgStore(databaseUrl: string): Store` — reads `fhir_resource`; `publish` sends to `fhir.<type>`, key
    `patientId(resource)`.
  - `createHandler(store: Store, opts?: { base?: string }): (req: IncomingMessage, res: ServerResponse) => Promise<void>`
  - Port `3007`, bound to `127.0.0.1`; env `PORT`, `DATABASE_URL` (default
    `postgres://fhir:fhir@localhost:5433/fhir`). Base path `/fhir`.

Behaviour the tests pin (FHIR R4 http semantics as `rest-semantics` taught them):

| Request | Response |
|---|---|
| `GET /fhir/metadata` | 200 CapabilityStatement listing each type in `TOPICS` with `read`, `search-type`, `create`, `update` and search params `patient`, `_id`, `_count` |
| `GET /fhir/<T>/<id>` | 200 resource with `ETag: W/"<meta.versionId ?? 1>"`; 404 OperationOutcome if absent or `T` not in `TOPICS` |
| `GET /fhir/<T>?patient=&_id=&_count=&_offset=` | 200 searchset Bundle, `total`, `link` `self` and `next` (next only when more remain, built from `_offset`); `_count` clamped 1..100, default 20 |
| `POST /fhir/<T>` | publishes with a new `crypto.randomUUID()` id, `meta.versionId: "1"`; 202 with `Location: /fhir/<T>/<id>` and ETag; `If-None-Exist: patient=…` or `_id=…` → 200 with the existing match without publishing; 412 if more than one matches |
| `PUT /fhir/<T>/<id>` | `If-Match` must equal the stored ETag or 412; publishes with `versionId` + 1; 202 with ETag |
| write with no patient reference, `T` not in `TOPICS`, or body type ≠ `T` | 422 OperationOutcome, nothing published |
| `publish` rejects | 503 OperationOutcome |

- [ ] **Step 1: Write the failing tests** in `server.test.ts`, starting the handler on port 0 like
  `apps/smart-auth/src/server.test.ts` does, over `memoryStore(seed)` with two patients (`p1`, `p2`) and
  observations for each:
  - `read returns the resource with its ETag` — `GET /fhir/Patient/p1` → 200, `ETag` is `W/"1"`.
  - `unknown type or id is 404 OperationOutcome` — `GET /fhir/Spaceship/x` and `/fhir/Patient/nope` → 404,
    `resourceType === "OperationOutcome"`.
  - `search by patient pages with a next link` — seed 25 observations for `p1`; `GET /fhir/Observation?patient=p1&_count=10`
    → `total === 25`, 10 entries, a `next` link; following `next` twice yields 25 distinct ids and no `next`
    on the last page.
  - `_count is clamped` — `_count=0` → 1 entry; `_count=10000` → at most 100; `_count=abc` → 20.
  - `create publishes and answers 202` — `POST /fhir/Observation` for `p1` → 202, `Location` matches
    `/fhir/Observation/<uuid>`, `store.published.length === 1`, published `meta.versionId === "1"`.
  - `conditional create finds the existing match` — `If-None-Exist: _id=<existing>` → 200, nothing published.
  - `update needs the current version` — `PUT` with `If-Match: W/"9"` → 412; with `W/"1"` → 202 and
    published `meta.versionId === "2"`.
  - `a write with no patient is refused` — `POST /fhir/Observation` with no `subject` → 422, nothing
    published; `POST /fhir/Practitioner` → 422.
  - `Kafka down is 503` — store whose `publish` rejects → 503 OperationOutcome.
  - `a read right after a write returns the old version` — `PUT` 202, then `GET` → still `W/"1"`.

- [ ] **Step 2: Run to see them fail.** Run: `pnpm --filter fhir-server test`. Expected: FAIL, cannot find
  `./server.ts`.

- [ ] **Step 3: Implement `store.ts`** (`memoryStore`, `pgStore`) with the signatures above. `pgStore.search`
  is one `select body, count(*) over () as total from fhir_resource where type=$1 [and patient_id=$2] [and id=$3] order by id limit $n offset $m`.
  `pgStore.publish` holds one connected producer (lazy, reused) and sends
  `{ topic: "fhir." + type, messages: [{ key: patientId(resource), value: JSON.stringify(resource) }] }`
  with a 5 s timeout so a dead broker fails fast.

- [ ] **Step 4: Implement `createHandler` in `server.ts`** with the table above. One `send(res, status, body,
  headers)` and one `outcome(status, code, diagnostics)` helper, as in `smart-auth`. Add the comment
  `shortcut: If-Match checks the version Postgres has, so two writes in the sink's lag window can both pass, use a version check in the sink when writes contend`.
  Entry: `if (import.meta.main)` listens on `127.0.0.1:${PORT ?? 3007}` over `pgStore(DATABASE_URL)`.

- [ ] **Step 5: Run the tests.** Run: `pnpm --filter fhir-server test && pnpm --filter fhir-server typecheck`.
  Expected: all pass. If Node refuses to strip types from `kafka-pipeline` (it resolves through
  `node_modules`), switch the import to a relative `../../kafka-pipeline/src/…` path and re-run.

- [ ] **Step 6: Write the integration test** `store.integration.test.ts`: with the demo stack up and a replay
  done, `pgStore` reads a `Patient` that `select id from fhir_resource where type='Patient' limit 1` returns;
  `publish` of an updated copy appears in `fhir_resource` with the new `meta.versionId` within 10 s (poll).
  Add `"test:integration": "node --test src/*.integration.test.ts"` and keep `"test": "node --test src/server.test.ts"`
  so `pnpm test` never touches Docker.

- [ ] **Step 7: Run it.** Run: `pnpm demo` (replay in the producer pane), then
  `pnpm --filter fhir-server test:integration`. Expected: PASS.

- [ ] **Step 8: Wire it in.** Add the `fhir-server` pane to `scripts/demo.sh` (`pnpm --filter fhir-server dev`,
  title `fhir-server: http://127.0.0.1:3007/fhir`); add its check to the run skill
  (`curl -s 127.0.0.1:3007/fhir/Patient?_count=1` returns a Bundle with `total` > 0); add the app to the
  root README table and port list; add the Werkmeister entry modelled on an existing node service.

- [ ] **Step 9: Remove `rest-semantics` and move its lesson.** Delete `apps/rest-semantics/`, remove it from
  the README table and `.werkmeister/services.yaml`. In `docs/03-rest-api-and-search.md`, replace its Try it
  with: the HL7 R4 http page link; then `apps/fhir-server/src/server.ts` for ETag, `If-Match`,
  `If-None-Exist` and `next`-link paging, each with a `curl` against `127.0.0.1:3007`; then a short
  paragraph on why a write answers 202 and a read right after it may be stale (writes go through Kafka,
  `pg-sink` is the one writer). Run `grep -rn rest-semantics .` — expected: no hits outside git history and
  the design doc.

- [ ] **Step 10: Full check.** Run: `pnpm install && pnpm test && pnpm typecheck && pnpm lint`. Expected: all
  pass.

- [ ] **Step 11: Commit**

```bash
git add -A apps/fhir-server apps/rest-semantics docs/03-rest-api-and-search.md README.md scripts/demo.sh \
  .werkmeister/services.yaml .claude/skills/run-the-system/SKILL.md package.json turbo.json pnpm-lock.yaml
git commit -m "feat(fhir-server): serve the pipeline's data as FHIR, writes through Kafka; retire rest-semantics"
```

### Task 5: smart-auth guards the FHIR server

**Files:**
- Modify: `apps/smart-auth/src/server.ts` — drop `resources` and the fixed `LAUNCH_CONTEXT`; `/fhir` forwards
- Modify: `apps/smart-auth/src/server.test.ts`
- Modify: `apps/smart-auth/src/client.ts` (launch with a patient)
- Modify: `apps/smart-auth/package.json` — add `"kafka-pipeline": "workspace:*"` (for `patientId`) and
  `"fhir-server": "workspace:*"` as a devDependency (tests only)
- Modify: `docs/05-security-smart.md` (Try it, line ~273), `scripts/demo.sh`, run skill, root README

**Interfaces:**
- Consumes: `createHandler`, `memoryStore` from Task 4 (tests start a real `fhir-server` handler over a
  memory store as the upstream).
- Produces (used by spec steps 3, 4, 10):
  - `createAuthHandler(opts: { upstream: string }): (req, res) => Promise<void>`; the old `handler` export is
    replaced. Entry reads `FHIR_UPSTREAM` (default `http://127.0.0.1:3007/fhir`), port stays `3005`.
  - `GET /ehr/launch?patient=<id>[&encounter=<id>]` — launch context from the query; 400 if `patient` is
    missing. Step 4 of the spec calls this from the dashboard.
  - `CLIENT` stays exported and single; multiple clients are spec step 3/4's plan.

Gateway rules (replace the in-memory `fhir()` function):

| Request with a valid token | Forwarded as |
|---|---|
| `GET /fhir/<T>/<id>` with a `patient/<T>.rs` or `.read` scope | `GET <upstream>/<T>/<id>`; if the result's patient (`patientId` from `kafka-pipeline/src/events.ts`) ≠ token patient → 404 |
| `GET /fhir/<T>?…` | `patient=<token patient>` set on the upstream query (overriding any other value; a different explicit `patient=` → 403); `next` links in the returned Bundle rewritten from the upstream base to `${base}/fhir` |
| `GET /fhir/metadata` and `/.well-known/smart-configuration` | metadata forwarded unauthenticated; SMART config served as today |
| no scope for `T` | 403 OperationOutcome, as today |
| writes | 405 OperationOutcome — `patient/*.c`/`.u` scopes are a later step's decision |
| upstream unreachable | 502 OperationOutcome |

- [ ] **Step 1: Update the tests.** Keep the three existing tests; change their setup so each starts
  `fhir-server`'s `createHandler(memoryStore(seed))` on port 0 and `createAuthHandler({ upstream })` on
  another, with seed = the current file's five resources (Patient `123` with an Observation and a
  MedicationRequest, Patient `999` with an Observation). `authorize()` now launches via
  `/ehr/launch?patient=123&encounter=enc-456`. Add:
  - `launch without a patient is 400`.
  - `search without patient= returns only the launch patient` — `GET /fhir/Observation` with the token →
    every entry's subject is `Patient/123`; Observation of `999` absent. (Review Focus 1.)
  - `next links point back at the gateway` — seed 25 observations for `123`, `_count=10` → `next` starts
    with the gateway's `${base}/fhir`.
  - `writes are refused` — `POST /fhir/Observation` → 405.
  - `upstream down is 502` — gateway with `upstream: "http://127.0.0.1:1"` → 502.

- [ ] **Step 2: Run to see them fail.** Run: `pnpm --filter smart-auth test`. Expected: FAIL on
  `createAuthHandler` not exported.

- [ ] **Step 3: Implement** `createAuthHandler` and the gateway rules in `server.ts` with `fetch`. Keep every
  OAuth check and comment the file has; only the data source and the launch context change.

- [ ] **Step 4: Run the tests.** Run: `pnpm --filter smart-auth test && pnpm --filter smart-auth typecheck`.
  Expected: PASS.

- [ ] **Step 5: Real data walk-through.** Update `client.ts` to launch with `PATIENT_ID` env or, when unset,
  the first Patient id from `GET <upstream>/Patient?_count=1`. With `pnpm demo` running and a replay done,
  run `pnpm --filter smart-auth demo`. Expected: every step prints as today, and the FHIR reads print a
  Synthea patient's name and that patient's observations; the MedicationRequest read still 403s
  (scope denied by the user).

- [ ] **Step 6: Wire it in.** Add the `smart-auth` pane to `scripts/demo.sh`, its check to the run skill
  (`pnpm --filter smart-auth demo` ends without error), and update the README row.

- [ ] **Step 7: Docs.** In `docs/05-security-smart.md`, Try it: the SMART App Launch spec and the SMART JS
  tutorial links; then `apps/smart-auth/src/server.ts` as the authorization server and gateway in front of
  `apps/fhir-server`, and the demo command against the running system. One paragraph: why the gateway adds
  `patient=` itself rather than trusting the client's query.

- [ ] **Step 8: Full check.** Run: `pnpm test && pnpm typecheck && pnpm lint`. Expected: all pass.

- [ ] **Step 9: Commit**

```bash
git add apps/smart-auth docs/05-security-smart.md scripts/demo.sh .claude/skills/run-the-system/SKILL.md \
  README.md pnpm-lock.yaml
git commit -m "feat(smart-auth): guard the FHIR server with SMART scopes on real patient data"
```
