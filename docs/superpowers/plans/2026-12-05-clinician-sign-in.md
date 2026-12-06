# Integrated app, step 3: clinicians sign in through smart-auth — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build step 3 of the design: `care-dashboard` signs clinicians in through `smart-auth` with OpenID
Connect, and every approval or rejection of a care task is recorded in `agent_audit` with the clinician's
`fhirUser`.

**Architecture:** `smart-auth` gains a second, confidential client (`care-dashboard`) that signs a user in
without an EHR launch: `/authorize` shows a small "pick a demo clinician" page, and the token response carries
an `id_token` with `fhirUser`, `name` and `nonce`. The dashboard does the authorization code flow with PKCE and
a client secret, verifies the `id_token` against `/jwks`, and keeps the clinician in an HMAC-signed cookie. A
Next 16 `proxy.ts` sends signed-out requests to sign-in; server actions and route handlers read the clinician
and write it into `agent_audit`. The dashboard gets no `patient/` scopes: it keeps reading its own Postgres
(spec, "Calls made after the builder check").

**Tech Stack:** Node ≥ 22 running TypeScript, `node:http`, `node:crypto` (RS256 verify, HMAC), `node:test`,
Next.js 16.5 (App Router, `proxy.ts`, Server Actions, `cookies()`), `pg`. No new runtime dependencies.

**Spec:** [docs/superpowers/specs/2026-12-05-integrated-app-design.md](../specs/2026-12-05-integrated-app-design.md)
(build order row 3). Builds on [2026-12-05-integrated-app-spine.md](2026-12-05-integrated-app-spine.md), Task 5.

**Scope:** Spec step 3 only. The dashboard launching `smart-app` (step 4) and agents reading FHIR (step 10) are
out. Acknowledging alerts and adding notes keep working signed-in but do not record who; only task decisions
do, as the spec asks. Work on a branch `jayboyer/clinician-sign-in` from `main`.

**Next 16 note:** Middleware is called Proxy since Next 16 (`src/proxy.ts`, export `proxy`, Node runtime by
default). Read `node_modules/next/dist/docs/app/api-reference/file-conventions/proxy.md` and
`.../app/guides/authentication.md` ("Optimistic checks with Proxy", "Server Actions", "Route Handlers") before
Task 2, as `apps/care-dashboard/AGENTS.md` asks. Per that guide the proxy is an optimistic check; server actions
and route handlers check the session again themselves.

## Global Constraints

- pnpm + Turborepo monorepo, Node ≥ 22, TypeScript run directly by Node, Biome.
- `pnpm test` does not need Docker; tests that need Postgres or Kafka go under `pnpm test:integration`.
- The repo works after every PR: `pnpm test` passes and `pnpm demo` starts every piece attached so far.
- Every PR updates the docs module it touches (module 05 here) in the same PR; no dead "Try it" links.
- `care-dashboard` owns its tables (`care_task`, `agent_audit`, …) and creates them in `ensureAppTables()`.
- The "not HIPAA compliant" notice stays; this sign-in is a demo, not production auth.
- New `shortcut:` comments follow the repo's form: `shortcut: <the limit>, <when to upgrade>`.
- Ports stay: smart-auth `3005`, care-dashboard `3006`, fhir-server `3007`.

## Review Focus

1. **A Postgres volume from before this change** (tables exist without the new columns) — expect the dashboard
   to add the columns on start (`alter table … add column if not exists`), not fail on insert. Checked in
   Task 3, Step 5 against the running demo's existing database.
2. **The dashboard client asking for more than sign-in** (`launch`, `patient/*.rs`, `offline_access`) — expect
   the granted scope to be `openid fhirUser` only and no `patient` in the token response. Test in Task 1.
3. **A code issued to `care-dashboard` redeemed without its secret, or as `demo-app`** — expect `401
   invalid_client` / `400 invalid_grant`, no tokens. Test in Task 1.
4. **`returnTo` pointing off-site** (`//evil.example`, `https://evil.example`, `/\evil.example`) — expect the
   redirect after sign-in to go to `/`. Test in Task 2.
5. **A tampered, expired or foreign-secret session cookie** (including after `SESSION_SECRET` changes) — expect
   "signed out" and a redirect to sign-in, never a 500. Test in Task 2.

---

### Task 1: smart-auth signs in the dashboard's clinicians

**Files:**
- Modify: `apps/smart-auth/src/server.ts`
- Modify: `apps/smart-auth/src/server.test.ts`

**Interfaces:**
- Consumes: the existing `createAuthHandler`, `signJwt`, `codes`, `issueTokens` in `server.ts`.
- Produces (used by Task 2):
  - `export const DASHBOARD_CLIENT = { client_id: "care-dashboard", redirect_uri: "http://localhost:3006/auth/callback" }`
  - `export const DEMO_USERS = [{ id: "pr-1", name: "Dr. Alex Rivera" }, { id: "pr-2", name: "Sam Chen, RN" }]`
  - `createAuthHandler(opts: { upstream: string; dashboardSecret?: string })` — `dashboardSecret` defaults to
    `process.env.DASHBOARD_CLIENT_SECRET ?? "dev-dashboard-secret"`; the entry point passes nothing new.
  - `GET /authorize` for `care-dashboard`: no `launch` needed; same `aud`, `response_type` and PKCE checks as
    today; answers `200 text/html`, a form posting to `/login` with a hidden `login` id and one radio
    `user` per `DEMO_USERS` entry. The pending request (client, granted scope, challenge, `nonce`, `state`)
    is kept in a `logins` map for 5 minutes.
  - `POST /login` (form: `login`, `user`) → `302` to `DASHBOARD_CLIENT.redirect_uri?code=…&state=…`; unknown
    or expired `login` or unknown `user` → `400` OAuth error. Each `login` id works once.
  - `POST /token` for `care-dashboard`: client auth by `Authorization: Basic base64(client_id:secret)`
    (`client_secret_basic`); PKCE still checked. Response has `access_token`, `scope: "openid fhirUser"`,
    `id_token`, no `patient`, no `refresh_token`.
  - `id_token` claims for a signed-in user: `iss: ${base}/fhir`, `sub: <user id>`, `aud: "care-dashboard"`,
    `nonce` (when the authorize request sent one), `name`, `fhirUser: ${base}/fhir/Practitioner/<user id>`,
    `iat`, `exp: iat + 300`.
  - `/.well-known/smart-configuration` adds `token_endpoint_auth_methods_supported: ["none", "client_secret_basic"]`
    and capability `"client-confidential-symmetric"`.

Rules that pin the design:
- A code remembers its `client_id`; redeeming it as another client is `invalid_grant`.
- Granted scope for `care-dashboard` = requested ∩ `["openid", "fhirUser"]`; anything else is dropped silently
  (as `DENIED_BY_USER` is today). `openid` missing → redirect back with `invalid_scope`.
- `Token.patient` becomes optional; the gateway already refuses a token with no `patient/` scope (403).
- Add `// shortcut: demo users with no password; a real IdP authenticates them, add one when the app leaves localhost`.
- Add `// shortcut: Practitioner/<id> is not in fhir_resource (Synthea's bundles here carry none); serve it when an app reads fhirUser`.
- `demo-app`'s EHR launch is unchanged; its three existing tests pass untouched.

- [ ] **Step 1: Write the failing tests** in `server.test.ts`, reusing `start(t)` and `location()`. A helper
  `signIn(base, { scope, nonce, user })` drives authorize → `/login` → returns the redirect URL. Tests:
  - `dashboard sign-in returns an id_token naming the clinician` — authorize with
    `scope=openid fhirUser`, `nonce=n-1`, pick `pr-2`, exchange with Basic auth → `200`; decode the
    `id_token` payload: `sub === "pr-2"`, `name === "Sam Chen, RN"`, `nonce === "n-1"`,
    `aud === "care-dashboard"`, `fhirUser === \`${base}/fhir/Practitioner/pr-2\``; body has no `patient` and
    no `refresh_token`.
  - `the dashboard gets sign-in scopes only` — request `openid fhirUser launch patient/*.rs offline_access` →
    `scope === "openid fhirUser"`. (Review Focus 2.)
  - `the dashboard's code needs its secret` — exchange with no `Authorization` → `401 invalid_client`; with a
    wrong secret → `401`; with `client_id=demo-app` in the form → `400 invalid_grant`. (Review Focus 3.)
  - `a login page id works once` — post `/login` twice with the same `login` → second is `400`.
  - `sign-in without openid is refused` — authorize with `scope=fhirUser` → redirect carries
    `error=invalid_scope`.
  - `the sign-in page lists the demo clinicians` — `GET /authorize` → `200`, `content-type` starts with
    `text/html`, body contains each `DEMO_USERS[].name`.
  - `the dashboard's token reads no FHIR` — `GET /fhir/Patient` with its `access_token` → `403`.

- [ ] **Step 2: Run to see them fail.** Run: `pnpm --filter smart-auth test`. Expected: FAIL, `DASHBOARD_CLIENT`
  not exported.

- [ ] **Step 3: Implement** in `server.ts` with the interfaces and rules above. One `clientFor(req, form)`
  that returns the authenticated client or `undefined` (compare secrets with `timingSafeEqual`). Keep every
  existing OAuth check and comment.

- [ ] **Step 4: Run the tests.** Run: `pnpm --filter smart-auth test && pnpm --filter smart-auth typecheck && pnpm --filter smart-auth lint`.
  Expected: PASS, including the existing EHR launch tests.

- [ ] **Step 5: Commit**

```bash
git add apps/smart-auth/src
git commit -m "feat(smart-auth): sign in the dashboard's clinicians with OIDC as a confidential client"
```

---

### Task 2: The dashboard requires sign-in

**Files:**
- Create: `apps/care-dashboard/src/lib/auth.ts` — pure, no Next imports: config, id_token check, sealed cookies
- Create: `apps/care-dashboard/src/lib/auth.test.ts`
- Create: `apps/care-dashboard/src/lib/session.ts` — Next side: read the session cookie
- Create: `apps/care-dashboard/src/app/auth/login/route.ts`, `src/app/auth/callback/route.ts`,
  `src/app/auth/logout/route.ts`
- Create: `apps/care-dashboard/src/proxy.ts`
- Modify: `apps/care-dashboard/src/app/layout.tsx` — clinician name and a Sign out button in the nav
- Modify: `apps/care-dashboard/package.json` — `"smart-auth": "workspace:*"` in devDependencies (test only)
- Modify: `docs/05-security-smart.md` (Try it), `.claude/skills/run-the-system/SKILL.md`

**Interfaces:**
- Consumes: Task 1's `DASHBOARD_CLIENT`, `DEMO_USERS`, `createAuthHandler`, the endpoints and claims above.
- Produces (used by Task 3):
  - `auth.ts`:
    - `export type Clinician = { fhirUser: string; name: string }`
    - `export const SMART_AUTH_URL = process.env.SMART_AUTH_URL ?? "http://localhost:3005"`,
      `CLIENT_ID = "care-dashboard"`, `CLIENT_SECRET = process.env.DASHBOARD_CLIENT_SECRET ?? "dev-dashboard-secret"`,
      `SESSION_SECRET = process.env.SESSION_SECRET ?? "dev-session-secret"`,
      `SESSION_COOKIE = "session"`, `TX_COOKIE = "auth_tx"`, `SESSION_TTL = 8 * 3600` (seconds).
      Add `// shortcut: dev secrets in code; set DASHBOARD_CLIENT_SECRET and SESSION_SECRET in any shared deployment`.
    - `export function verifyIdToken(idToken: string, keys: JsonWebKey[], expect: { issuer: string; audience: string; nonce: string }, now = Date.now()): Clinician`
      — throws `Error` naming the failed check. Accepts only header `alg: "RS256"` with a `kid` found in
      `keys`; verifies with `crypto.verify("sha256", …)` over `createPublicKey({ key, format: "jwk" })`;
      then `iss`, `aud`, `exp > now/1000`, `nonce`, and that `fhirUser` and `name` are strings.
    - `export function seal(value: object, secret: string, ttlSeconds: number, now = Date.now()): string`
      — `base64url(JSON {…value, exp})` + `.` + base64url HMAC-SHA256.
    - `export function unseal<T>(sealed: string | undefined, secret: string, now = Date.now()): T | undefined`
      — `undefined` on missing, malformed, bad MAC (`timingSafeEqual`) or expired; never throws.
    - `export function safeReturnTo(raw: string | null): string` — `raw` if it starts with `/` and not `//`
      or `/\`, else `"/"`.
  - `session.ts`: `getClinician(): Promise<Clinician | undefined>` (`cookies()` + `unseal`) and
    `requireClinician(): Promise<Clinician>` (`redirect("/auth/login")` from `next/navigation` when signed out).

Routes:

| Route | Does |
|---|---|
| `GET /auth/login?returnTo=` | Fetch `${SMART_AUTH_URL}/fhir/.well-known/smart-configuration`; make `state`, `nonce`, PKCE verifier; set `TX_COOKIE` = `seal({ state, nonce, verifier, returnTo }, SESSION_SECRET, 600)` (httpOnly, `sameSite: "lax"`, path `/auth`); `302` to `authorization_endpoint` with `response_type=code`, `client_id`, `redirect_uri` (`DASHBOARD_CLIENT.redirect_uri`), `scope=openid fhirUser`, `aud=${SMART_AUTH_URL}/fhir`, `state`, `nonce`, `code_challenge`, `code_challenge_method=S256`. smart-auth unreachable → `502` plain text naming the URL and "start smart-auth". |
| `GET /auth/callback` | `unseal` the tx cookie; `state` must match; `error` param → show it; exchange `code` at `token_endpoint` with Basic auth and `code_verifier`; fetch `jwks_uri`; `verifyIdToken` with `issuer` from discovery, `audience: CLIENT_ID`, the tx `nonce`; set `SESSION_COOKIE` = `seal(clinician, SESSION_SECRET, SESSION_TTL)` (httpOnly, `sameSite: "lax"`, `secure` only when `NODE_ENV === "production"`, path `/`); delete the tx cookie; `302` to `safeReturnTo(tx.returnTo)`. Any failure → `400` plain text "Sign-in failed: <reason>" with a link to `/auth/login`. |
| `POST /auth/logout` | Delete `SESSION_COOKIE`; `303` to `/auth/login`. |

`proxy.ts`: `export function proxy(request: NextRequest)`; `config.matcher = ["/((?!_next/static|_next/image|favicon.ico|auth/).*)"]`.
`unseal(cookie, SESSION_SECRET)` → pass through; else `/api/*` → `401` JSON `{ error: "sign in" }`, other paths →
`302` to `/auth/login?returnTo=<pathname+search>`.

- [ ] **Step 1: Write the failing tests** in `auth.test.ts` (`node:test`, relative imports like `fhir.test.ts`):
  - `verifyIdToken accepts a token signed by the key` — sign with a key from `generateKeyPairSync("rsa")`,
    `kid: "k1"` → returns `{ fhirUser, name }`.
  - `verifyIdToken refuses` — one assertion each with `assert.throws`: another key's signature, `alg: "none"`
    with empty signature, unknown `kid`, wrong `iss`, wrong `aud`, `exp` in the past, wrong `nonce`.
  - `sealed values round-trip and resist tampering` — `unseal(seal(v))` deep-equals `v` plus `exp`; a flipped
    payload character, a different secret, `now` past `exp`, `"garbage"` and `undefined` all give `undefined`.
    (Review Focus 5.)
  - `returnTo stays on this site` — `"/patients/1?x=1"` kept; `"//evil.example"`, `"https://evil.example"`,
    `"/\\evil.example"`, `null`, `""` → `"/"`. (Review Focus 4.)
  - `a real smart-auth sign-in verifies` — start `smart-auth`'s `createAuthHandler({ upstream: "http://127.0.0.1:1/fhir", dashboardSecret: "s" })`
    on port 0, do discovery, authorize, `/login` as `pr-1`, token with Basic `care-dashboard:s`, fetch
    `jwks_uri`, then `verifyIdToken(…, { issuer: config.issuer, audience: "care-dashboard", nonce })` →
    `name === "Dr. Alex Rivera"`. This pins that the two apps agree on `iss`, `aud` and `nonce`.

- [ ] **Step 2: Run to see them fail.** Run: `pnpm install && pnpm --filter care-dashboard test`. Expected:
  FAIL, cannot find `./auth.ts`.

- [ ] **Step 3: Implement `auth.ts`** with the signatures above.

- [ ] **Step 4: Run the tests.** Run: `pnpm --filter care-dashboard test`. Expected: PASS.

- [ ] **Step 5: Implement `session.ts`, the three routes, `proxy.ts` and the nav.** The nav shows
  `clinician.name` and a `<form action="/auth/logout" method="post"><button>Sign out</button></form>`; the
  layout calls `getClinician()` and renders the nav's sign-in part only when it returns one.

- [ ] **Step 6: Check it builds.** Run: `pnpm --filter care-dashboard typecheck && pnpm --filter care-dashboard lint && pnpm --filter care-dashboard build`.
  Expected: all pass; the build output lists `Proxy` (or `ƒ Proxy (Middleware)`).

- [ ] **Step 7: Walk through it.** With `pnpm demo` running: open `http://localhost:3006/alerts` in a private
  window. Expected: redirect to smart-auth's page with the two clinicians; pick Dr. Alex Rivera; land back on
  `/alerts` with the name in the nav. Sign out → back at the clinician page. Stop the smart-auth pane, open
  `/auth/login` → the 502 text; restart it.

- [ ] **Step 8: Docs.** `docs/05-security-smart.md`, Try it, a new item after the EHR launch walk-through:
  sign in to the dashboard, with links to `apps/smart-auth/src/server.ts` and
  `apps/care-dashboard/src/lib/auth.ts`, and the DevTools steps (Network: `authorize`, `/login`, `callback`;
  the `id_token` is not visible in the browser because the dashboard exchanges the code server-side). One
  paragraph, **Sign-in is not a launch**: the dashboard is a confidential client that wants to know *who* the
  user is (`openid fhirUser`, checked with the `nonce` and the server's keys), so it gets no `patient/` scopes;
  a launched app wants access to *one patient's* data. Run skill: add a check "open
  http://localhost:3006 → smart-auth's sign-in page; pick a clinician → the dashboard".

- [ ] **Step 9: Commit**

```bash
git add apps/care-dashboard docs/05-security-smart.md .claude/skills/run-the-system/SKILL.md pnpm-lock.yaml
git commit -m "feat(care-dashboard): sign clinicians in through smart-auth with OpenID Connect"
```

---

### Task 3: Approvals record who

**Files:**
- Modify: `apps/care-dashboard/src/lib/db.ts` (`APP_TABLES`)
- Modify: `apps/care-dashboard/src/lib/agent/client.ts` (`RunContext`, `audit`)
- Modify: `apps/care-dashboard/src/worker/care-agent.ts` (store `run_id` on the task)
- Modify: `apps/care-dashboard/src/lib/actions.ts` (`decideTask`)
- Modify: `apps/care-dashboard/src/app/api/agent/route.ts` (the chat run's actor)
- Modify: `apps/care-dashboard/README.md`

**Interfaces:**
- Consumes: `requireClinician()`, `getClinician()`, `Clinician` from Task 2.
- Produces:
  - Schema, appended to `APP_TABLES` so an existing database upgrades (Review Focus 1):
    `alter table care_task add column if not exists run_id text, add column if not exists decided_by text;`
    `alter table agent_audit add column if not exists actor text;` — `actor` is the clinician's `fhirUser`;
    `null` for the Kafka-triggered worker, which acts for no one.
  - `RunContext = { runId: string; agent: "chat" | "care-task"; patientId: string; actor?: string }`;
    `audit()` writes `ctx.actor ?? null`.
  - `decideTask(taskId, decision)` keeps its signature and `AckResult`; it now calls `requireClinician()` and
    records the decision and its audit row in **one** statement, so a decision can never exist without its
    audit row:

```sql
with d as (
  update care_task set status = $2, decided_at = now(), decided_by = $3
  where id = $1 and status = 'proposed'
  returning id, run_id, patient_id
)
insert into agent_audit (run_id, agent, patient_id, tool, input, actor)
select coalesce(run_id, 'unknown'), 'care-task', patient_id, 'decide_task',
       jsonb_build_object('task_id', id, 'decision', $2::text), $3
from d returning id
```

  An empty result still means "already decided".

- [ ] **Step 1: Schema and audit.** Add the `alter` lines to `APP_TABLES`, `actor` to `RunContext` and the
  `audit()` insert, and `run_id` (`ctx.runId`) to the worker's `insert into care_task`.

- [ ] **Step 2: Who decided.** Change `decideTask` to the statement above with `$3 = (await requireClinician()).fhirUser`.

- [ ] **Step 3: Who chatted.** In `api/agent/route.ts`, `const who = await getClinician()`; none → `401`;
  pass `actor: who.fhirUser` in the run context.

- [ ] **Step 4: Check.** Run: `pnpm test && pnpm typecheck && pnpm lint`. Expected: all pass.

- [ ] **Step 5: Walk through it on the existing database.** Restart the dashboard pane against the demo's
  current Postgres volume (do not reset it), sign in as Sam Chen, RN, approve one proposed task on `/alerts`,
  ask the chat one question on a patient page, then run:

```bash
docker compose -f apps/kafka-pipeline/docker-compose.yml exec postgres psql -U fhir -d fhir -c \
  "select agent, tool, actor, input from agent_audit order by id desc limit 5"
```

  Expected: a `decide_task` row with `actor` ending `/Practitioner/pr-2` and `{"decision": "approved", …}`,
  the chat's tool rows with the same `actor`, and no error from the old tables. If no task is proposed yet,
  run the care-agent pane until one is.

- [ ] **Step 6: Docs.** README: the `agent_audit` row in the tables list becomes "Every tool call and every
  task decision: run, agent, patient, tool, input, and the signed-in clinician (`actor`)"; the
  **Authentication and authorization** limitation becomes: clinicians sign in through `smart-auth`, but any
  signed-in clinician still sees every patient, and views are not audited, only agent reads and decisions.

- [ ] **Step 7: Commit**

```bash
git add apps/care-dashboard
git commit -m "feat(care-dashboard): record which clinician approved a task and who asked the chat agent"
```
