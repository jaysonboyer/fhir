# Integrated app, step 4: the dashboard launches smart-app — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build step 4 of the design: on a patient's page in `care-dashboard`, a signed-in clinician opens
`smart-app` with an EHR launch for that patient, against `smart-auth` and the system's FHIR server instead of
the public SMART launcher. `cerner-smart-app` stays as the vendor-sandbox app (Oracle Health), and the docs
set it beside the dashboard's launch as the same flow against a real EHR's sandbox.

**Architecture:** The launch context comes from the dashboard, as the spec says ("launch context comes from
the dashboard"). Today anyone can `GET /ehr/launch?patient=<id>` on smart-auth and mint a launch for any
patient. That endpoint becomes `POST /ehr/launch`, callable only by the dashboard with its client secret
(the same `client_secret_basic` as step 3), naming the app, the patient and the clinician's `fhirUser`.
smart-auth answers with the app's registered launch URL plus `iss` and `launch`; the dashboard's route
handler redirects the browser there in a new tab. smart-app is registered in smart-auth as a public client,
the launch is bound to that app and the clinician, works once and expires, and smart-auth answers CORS for
smart-app's origin because smart-app is a browser app on another port. `smart-auth`'s CLI demo client
(`pnpm --filter smart-auth demo`) keeps working by minting its launch the same way.

**Tech Stack:** Node ≥ 22 running TypeScript, `node:http`, `node:test`, Next.js 16.5 route handlers, Vite +
`fhirclient` (smart-app, unchanged apart from its client id). No new dependencies.

**Spec:** [docs/superpowers/specs/2026-12-05-integrated-app-design.md](../specs/2026-12-05-integrated-app-design.md)
(build order row 4; "What happens to each existing app": `smart-auth`, `smart-app`, `cerner-smart-app`).
**Changed 2026-12-09 (Jay), spec updated to match:** the spec first removed `cerner-smart-app`; it now stays. It is
the only app here registered with a real EHR vendor (Oracle Health's code console), and it is the vendor-sandbox
demo in [docs/handoff-ehr-integration-evidence.md](../../handoff-ehr-integration-evidence.md).
Builds on [2026-12-05-clinician-sign-in.md](2026-12-05-clinician-sign-in.md) (the dashboard's client secret,
`DEMO_USERS`, `getClinician()`).

**Scope:** Spec step 4 only. CDS Hooks cards that launch the app (step 5), Practitioner resources behind
`fhirUser`, and an approval screen in smart-auth are out. Launches are not written to `agent_audit` (the spec
asks only for task approvals there). Work on a branch `jayboyer/ehr-launch` from `main`.

## Global Constraints

- pnpm + Turborepo monorepo, Node ≥ 22, TypeScript run directly by Node, Biome.
- Tests may need the running system (spec, "Calls made after the builder check": the Docker-free rule was
  overturned 2026-12-06). Unit tests stay in-memory where that is enough; the browser test of the launch runs
  against `pnpm demo`'s stack.
- The repo works after every PR: `pnpm test` passes and `pnpm demo` starts every piece attached so far.
- Every PR updates the docs modules it touches (05 and 10 here) in the same PR; no dead "Try it" links; no
  dead link to `apps/cerner-smart-app`: it stays, and every doc that names it must still be right after Task 3.
- `.werkmeister/services.yaml` tracks every app added or removed; run `werkmeister registry sync` after editing.
- `scripts/demo.sh` starts each new process in its own pane.
- New `shortcut:` comments follow the repo's form: `shortcut: <the limit>, <when to upgrade>`.
- Ports: smart-app `5173`, smart-auth `3005`, care-dashboard `3006`, fhir-server `3007`.

## Review Focus

1. **A launch made for one app redeemed by another, or redeemed twice** (the `launch` value leaks into
   browser history and logs) — expect smart-auth to refuse the second authorize and any authorize from a
   different `client_id`, with an error redirect and no code. Test in Task 1.
2. **Something other than the dashboard minting a launch** (no secret, wrong secret, unknown `fhirUser`,
   unknown app, no patient) — expect `401` / `400` and no launch. Test in Task 1.
3. **smart-app's browser calls refused by CORS** (discovery, `/token`, the preflight for FHIR reads with
   `Authorization`) — expect `Access-Control-Allow-Origin: http://localhost:5173` on those answers and on a
   `204` to `OPTIONS`, and no such header for any other origin. Test in Task 1; end to end in Task 2's browser test (`e2e/ehr-launch.spec.ts`).
4. **Port 5173 already taken when `pnpm demo` starts smart-app** — Vite would quietly move to 5174 and every
   launch would fail with a redirect_uri mismatch. Expect smart-app to fail to start instead
   (`--strictPort`). Checked by hand in Task 2, Step 9.
5. **A signed-out clinician (expired session) clicking "Open in smart-app"** — the proxy's redirect to sign-in
   must not replay a POST into `/auth/login` (a `405`). Expect the sign-in page, then the patient's page.
   Test in Task 2 (`e2e/ehr-launch.spec.ts`).

---

### Task 1: smart-auth takes launches from the dashboard and registers smart-app

**Files:**
- Modify: `apps/smart-auth/src/server.ts`
- Modify: `apps/smart-auth/src/server.test.ts`
- Modify: `apps/smart-auth/src/client.ts`

**Interfaces:**
- Consumes: `DASHBOARD_CLIENT`, `DEMO_USERS`, `clientFor`, `createAuthHandler(opts: { upstream; dashboardSecret? })`
  from step 3.
- Produces (used by Task 2):
  - `export const SMART_APP = { client_id: "smart-app", redirect_uri: \`${SMART_APP_URL}/index.html\`, launch_url: \`${SMART_APP_URL}/launch.html\` }`
    where `SMART_APP_URL = process.env.SMART_APP_URL ?? "http://localhost:5173"`. `CLIENT` (`demo-app`) stays,
    for `client.ts` and the tests. Both are public, launchable apps: `const APPS = [CLIENT, SMART_APP]`.
  - `POST /ehr/launch`, form-encoded, `Authorization: Basic base64(care-dashboard:<secret>)`. Fields:
    `client_id` (one of `APPS`), `patient` (required), `encounter` (optional), `fhirUser` (required; must equal
    `${base}/fhir/Practitioner/<id>` for a `DEMO_USERS` entry). Answers `200 {"url": "<app.launch_url>?iss=<base>/fhir&launch=<launch>"}`.
    Missing or wrong secret → `401 invalid_client`; any other bad field → `400 invalid_request`.
  - The old `GET /ehr/launch` is removed (it answers the generic `404`).
  - Launches are kept as `{ client_id, patient, encounter?, user, expires: now + 5 min }`. `/authorize`
    deletes the launch on first use, and refuses it (error redirect `invalid_request`) when it is unknown,
    expired or was minted for another `client_id`.
  - The id_token of a launched app names the launching clinician (`sub` = user id, `name`, `fhirUser`); the
    `?? { id: "pr-1" }` fallback in `issueTokens` goes, so an id_token is only issued when the context has a user.
  - CORS: every response to a request whose `Origin` is `new URL(SMART_APP_URL).origin` carries
    `Access-Control-Allow-Origin: <that origin>` and `Vary: Origin`; `OPTIONS` on any path answers `204` with
    `Access-Control-Allow-Methods: GET, POST` and `Access-Control-Allow-Headers: Authorization, Content-Type`.
    Other origins get no CORS headers. Set them once in `handle` with `res.setHeader` before routing.

- [ ] **Step 1: Rewrite the test helpers for a POSTed launch, and write the new tests**

In `server.test.ts`, replace the `GET /ehr/launch` call in `authorize()` with a helper
`mintLaunch(base, fields: Record<string, string> = {}, secret = SECRET): Promise<Response>` that POSTs
`{ client_id: CLIENT.client_id, patient: "123", encounter: "enc-456", fhirUser: \`${base}/fhir/Practitioner/pr-1\`, ...fields }`
with Basic `care-dashboard:<secret>`; `authorize()` reads `launch` from `new URL((await res.json()).url)`.
Replace the test "launch without a patient is 400" with these:

```ts
test("only the dashboard can mint a launch, and only for a known app, patient and clinician", async (t) => {
  const base = await start(t);
  assert.equal((await mintLaunch(base, {}, "wrong")).status, 401);
  assert.equal((await fetch(`${base}/ehr/launch`, { method: "POST" })).status, 401);
  for (const bad of [{ patient: "" }, { client_id: "nope" }, { fhirUser: `${base}/fhir/Practitioner/pr-9` }])
    assert.equal((await mintLaunch(base, bad)).status, 400, JSON.stringify(bad));
  assert.equal((await fetch(`${base}/ehr/launch?patient=123`, { redirect: "manual" })).status, 404);
});

test("a launch for smart-app points at its launch URL with iss and launch", async (t) => {
  const base = await start(t);
  const url = new URL((await (await mintLaunch(base, { client_id: SMART_APP.client_id })).json()).url);
  assert.equal(`${url.origin}${url.pathname}`, SMART_APP.launch_url);
  assert.equal(url.searchParams.get("iss"), `${base}/fhir`);
  assert.ok(url.searchParams.get("launch"));
});

test("a launch works once, and only for the app it was minted for", async (t) => {
  const base = await start(t);
  const launch = new URL((await (await mintLaunch(base)).json()).url).searchParams.get("launch") ?? "";
  const asSmartApp = new URL(
    (await authorize(base, { launch, client_id: SMART_APP.client_id, redirect_uri: SMART_APP.redirect_uri })).headers.get("location") ?? "",
  );
  assert.equal(asSmartApp.searchParams.get("error"), "invalid_request");
  // The refused attempt above spent the launch, so the right app cannot use it afterwards either.
  const again = new URL((await authorize(base, { launch })).headers.get("location") ?? "");
  assert.equal(again.searchParams.get("error"), "invalid_request");
});

test("the launched app's id_token names the clinician who launched it", async (t) => {
  const base = await start(t);
  // getTokens() goes through authorize(); pass fhirUser pr-2 through to mintLaunch for this test
  const { res } = await getTokens(base, { fhirUser: `${base}/fhir/Practitioner/pr-2` });
  const id = claims((await res.json()).id_token);
  assert.equal(id.fhirUser, `${base}/fhir/Practitioner/pr-2`);
  assert.equal(id.name, "Sam Chen, RN");
  assert.equal(id.aud, CLIENT.client_id);
});

test("smart-app's origin gets CORS answers; others do not", async (t) => {
  const base = await start(t);
  const origin = new URL(SMART_APP.launch_url).origin;
  const pre = await fetch(`${base}/fhir/Patient/123`, {
    method: "OPTIONS",
    headers: { Origin: origin, "Access-Control-Request-Headers": "authorization" },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), origin);
  assert.match(pre.headers.get("access-control-allow-headers") ?? "", /Authorization/);
  const conf = await fetch(`${base}/fhir/.well-known/smart-configuration`, { headers: { Origin: origin } });
  assert.equal(conf.headers.get("access-control-allow-origin"), origin);
  const evil = await fetch(`${base}/fhir/.well-known/smart-configuration`, { headers: { Origin: "http://evil.example" } });
  assert.equal(evil.headers.get("access-control-allow-origin"), null);
});
```

The "works once" test's middle comment is the decision: a launch is deleted on the first authorize that
names it, whether or not that authorize succeeds. `getTokens(base, launchFields = {})` and
`authorize(base, overrides = {}, launchFields = {})` gain the `launchFields` parameter passed to `mintLaunch`.
Import `SMART_APP` from `./server.ts`.

- [ ] **Step 2: Run the tests to watch them fail**

Run: `pnpm --filter smart-auth test`
Expected: FAIL — `SMART_APP` is not exported, and every launch test fails because `POST /ehr/launch` is `404`.

- [ ] **Step 3: Implement the Interfaces above in `server.ts`**

`authorize()` finds the client among `[...APPS, DASHBOARD_CLIENT]`; the launch branch checks
`context.client_id === client.client_id && context.expires > Date.now()` after `launches.delete(...)`, and
copies `user` into the grant. `clientFor` accepts a form `client_id` that is any of `APPS`. The dashboard's
Basic check is shared by `/token` and `/ehr/launch` (extract it to `isDashboard(req, secret): boolean`).
Update the file's header comment: the EHR side is now the dashboard, which mints launches over the back
channel. Add
`// shortcut: one SMART_APP_URL origin for CORS and redirect_uri; register per-environment clients when the app is deployed`.

- [ ] **Step 4: Update `client.ts` to mint its launch as the EHR**

Step 1 of its printout POSTs to `${ehr}/ehr/launch` with Basic `care-dashboard:${process.env.DASHBOARD_CLIENT_SECRET ?? "dev-dashboard-secret"}`,
`client_id: "demo-app"`, the patient, and `fhirUser: \`${ehr}/fhir/Practitioner/pr-1\``; it then reads `iss`
and `launch` from the returned `url`. Its printed line says the EHR's server asked smart-auth for the launch.

- [ ] **Step 5: Run the tests to watch them pass**

Run: `pnpm --filter smart-auth test && pnpm --filter smart-auth typecheck && pnpm lint`
Expected: PASS, all smart-auth tests including the five new ones; no type or lint errors.

- [ ] **Step 6: Commit**

```bash
git add apps/smart-auth/src
git commit -m "feat(smart-auth): take EHR launches from the dashboard and register smart-app"
```

---

### Task 2: the dashboard opens smart-app for the open patient

**Files:**
- Create: `apps/care-dashboard/src/lib/launch.ts`
- Create: `apps/care-dashboard/src/lib/launch.test.ts`
- Create: `e2e/ehr-launch.spec.ts`
- Modify: `playwright.config.ts` (a `system` project)
- Create: `apps/care-dashboard/src/app/patients/[id]/launch/route.ts`
- Modify: `apps/care-dashboard/src/app/patients/[id]/page.tsx` (patient header)
- Modify: `apps/care-dashboard/src/proxy.ts`
- Modify: `apps/smart-app/src/launch.ts`, `apps/smart-app/package.json`
- Modify: `scripts/demo.sh`, `.claude/skills/run-the-system/SKILL.md`

**Interfaces:**
- Consumes: Task 1's `POST /ehr/launch` and `SMART_APP`; step 3's `SMART_AUTH_URL`, `CLIENT_ID`,
  `CLIENT_SECRET` (`src/lib/auth.ts`), `getClinician()` (`src/lib/session.ts`), `getPatient(id)` (`src/lib/queries`).
- Produces:
  - `export const SMART_APP_ID = "smart-app"` and
    `export async function createLaunch(input: { patient: string; fhirUser: string }, auth = { url: SMART_AUTH_URL, secret: CLIENT_SECRET }): Promise<string>`
    in `src/lib/launch.ts` (no Next imports): POSTs to `${auth.url}/ehr/launch` as `CLIENT_ID` with Basic
    auth and `client_id: SMART_APP_ID`; returns the `url`; throws `Error("smart-auth refused the launch: <status> <error_description>")`
    on a non-200, and lets a network error propagate.
  - `POST /patients/[id]/launch`: no clinician → `401`; `Origin` header present and not the request's own
    origin → `403`; no such patient → `404`; `createLaunch` throws → `502` plain text
    `"Could not launch smart-app: <message>"`; otherwise `303` to the returned URL.
    `GET /patients/[id]/launch` → `303` to `/patients/[id]` (where a sign-in's `returnTo` lands).
  - Patient header: `<form method="post" action={\`/patients/${id}/launch\`} target="_blank">` with a button
    "Open in smart-app".
  - `proxy.ts`: the redirect to sign-in uses status `303` for non-GET requests (`307` stays for GET), so a
    POST is never replayed into `/auth/login`.

- [ ] **Step 1: Write the failing test**

`launch.test.ts`, against a real `createAuthHandler` as `auth.test.ts` does:

```ts
test("createLaunch returns smart-app's launch URL, and the launch carries the patient", async (t) => {
  const base = await startAuth(t, "s"); // createAuthHandler({ upstream: "http://127.0.0.1:1/fhir", dashboardSecret: "s" })
  const url = new URL(await createLaunch({ patient: "p-42", fhirUser: `${base}/fhir/Practitioner/pr-1` }, { url: base, secret: "s" }));
  assert.equal(`${url.origin}${url.pathname}`, SMART_APP.launch_url);
  // Play smart-app: authorize with the launch, redeem the code, read the launch context.
  const tokens = await redeemAsSmartApp(base, url.searchParams.get("launch") ?? "");
  assert.equal(tokens.patient, "p-42");
});

test("createLaunch with the wrong secret throws smart-auth's refusal", async (t) => {
  const base = await startAuth(t, "s");
  await assert.rejects(
    createLaunch({ patient: "p-42", fhirUser: `${base}/fhir/Practitioner/pr-1` }, { url: base, secret: "x" }),
    /refused the launch: 401/,
  );
});
```

`redeemAsSmartApp(base, launch)` is a local helper: `GET /authorize` with `client_id: SMART_APP.client_id`,
`redirect_uri: SMART_APP.redirect_uri`, `scope: "launch openid fhirUser patient/*.read"`, `aud: ${base}/fhir`,
PKCE S256 and the launch, then `POST /token` with `client_id` and the verifier; returns the JSON.

- [ ] **Step 2: Run it to watch it fail**

Run: `pnpm --filter care-dashboard test`
Expected: FAIL — `./launch.ts` does not exist.

- [ ] **Step 3: Implement `createLaunch` in `src/lib/launch.ts`**

- [ ] **Step 4: Run it to watch it pass**

Run: `pnpm --filter care-dashboard test && pnpm --filter care-dashboard typecheck`
Expected: PASS.

- [ ] **Step 5: Write the browser test of the launch, against the running system**

`e2e/ehr-launch.spec.ts`, run by a new Playwright project `system` in `playwright.config.ts`:
`{ name: "system", testMatch: /ehr-launch\.spec\.ts/, use: { ...devices["Desktop Chrome"], baseURL: process.env.DASHBOARD_URL ?? "http://localhost:3006" } }`;
the existing `chromium` project gets `testIgnore: /ehr-launch\.spec\.ts/`. The `system` project has no
`webServer`: it needs `pnpm demo` running with the patients replayed, and says so in a comment at the top of
the spec.

```ts
// A patient with medications, found the way the EHR would: straight from fhir-server, no token.
async function patientWithMeds(request: APIRequestContext) {
  const bundle = await (await request.get("http://127.0.0.1:3007/fhir/MedicationRequest?_count=1")).json();
  const id = bundle.entry?.[0]?.resource.subject.reference.split("/")[1];
  expect(id, "no MedicationRequest in fhir-server: replay the patients (pnpm produce)").toBeTruthy();
  return id as string;
}

async function signIn(page: Page, returnTo: string) {
  await page.goto(returnTo); // -> /auth/login -> smart-auth's sign-in page
  await page.getByLabel("Dr. Alex Rivera").check();
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`**${returnTo}`);
}

test("Open in smart-app launches it for the open patient", async ({ page, context, request }) => {
  const id = await patientWithMeds(request);
  await signIn(page, `/patients/${id}`);
  const name = (await page.getByRole("heading", { level: 1 }).textContent()) ?? "";
  const [app] = await Promise.all([context.waitForEvent("page"), page.getByRole("button", { name: "Open in smart-app" }).click()]);
  await app.waitForURL(/localhost:5173\/index\.html/);
  await expect(app.locator("#raw")).toContainText(`"id": "${id}"`);
  for (const part of name.split(" ").filter(Boolean)) await expect(app.locator("#patient")).toContainText(part);
  await expect(app.locator("#meds li").first()).not.toHaveText("No medications found for the selected patient");
});

test("a signed-out launch goes to sign-in, then to the patient's page", async ({ page, request }) => {
  const id = await patientWithMeds(request);
  const res = await request.post(`/patients/${id}/launch`, { maxRedirects: 0 });
  expect(res.status()).toBe(303);
  expect(res.headers().location).toContain("/auth/login?returnTo=");
  await signIn(page, `/patients/${id}/launch`); // GET after sign-in
  await expect(page).toHaveURL(new RegExp(`/patients/${id}$`));
});

test("a launch posted from another site is refused", async ({ page, request }) => {
  const id = await patientWithMeds(request);
  await signIn(page, `/patients/${id}`);
  const res = await page.request.post(`/patients/${id}/launch`, { headers: { Origin: "http://evil.example" }, maxRedirects: 0 });
  expect(res.status()).toBe(403);
});
```

`signIn` in the second test waits for `/patients/<id>/launch`, which redirects on to `/patients/<id>`; let it
wait on the final URL instead if Playwright's glob does not match the intermediate one. Smart-app's
patient name format differs from the dashboard's (`given family` vs `cleanName`), hence the per-word check.

- [ ] **Step 6: Run it to watch it fail**

Restart the demo so smart-auth runs Task 1's code (`pnpm demo:stop && pnpm demo`, replay if Postgres is empty).
Run: `pnpm e2e --project system`
Expected: FAIL — no "Open in smart-app" button; `POST /patients/<id>/launch` is `404`.

- [ ] **Step 7: Add the route handler, the header button and the proxy status**

As in Interfaces. The button sits in the patient header next to the risk badge; reuse the existing button
styles in `globals.css` (add none unless the header has no button style). Comment on the form: the EHR, not
the app, decides the patient — the app only learns it from the token response.

- [ ] **Step 8: Make smart-app the registered client, and start it with the system**

- `apps/smart-app/src/launch.ts`: `clientId: "smart-app"`; replace the comment about the launcher accepting
  any id with: smart-auth registers `smart-app` with this redirect URI; the public launcher accepts any id, so
  the launcher tests (`pnpm e2e --project chromium`) keep working against it. Scope stays
  `launch openid fhirUser patient/*.read`.
- `apps/smart-app/package.json`: `"dev": "vite --host 0.0.0.0 --port 5173 --strictPort"`.
- `scripts/demo.sh`: `APP=$ROOT/apps/smart-app` and a pane
  `pane demo "smart-app: http://localhost:5173 (launched from a patient page)" "$APP" "pnpm dev"` after smart-auth.
- `run-the-system` skill: a table row for the smart-app pane, and check 7: "**EHR launch from the dashboard.**
  `pnpm e2e --project system` passes: a browser signs in, opens a patient, clicks **Open in smart-app** and
  sees that patient in the new tab. `Launch failed` with a redirect_uri error means smart-app is not on 5173."

- [ ] **Step 9: Run the browser tests to watch them pass**

Restart the demo (`pnpm demo:stop && pnpm demo`) so the smart-app pane starts.
Run: `pnpm e2e`
Expected: PASS — the three `system` tests and the three launcher tests. Then, by hand (Review Focus 4): with
port 5173 held by `python3 -m http.server 5173`, `pnpm --filter smart-app dev` exits with "Port 5173 is
already in use".

- [ ] **Step 10: Run the whole suite and commit**

Run: `pnpm test && pnpm lint && pnpm typecheck`
Expected: every turbo task passes.

```bash
git add apps/care-dashboard apps/smart-app e2e/ehr-launch.spec.ts playwright.config.ts scripts/demo.sh .claude/skills/run-the-system/SKILL.md
git commit -m "feat(care-dashboard): open smart-app with an EHR launch for the open patient"
```

---

### Task 3: keep cerner-smart-app as the vendor-sandbox app; docs 05 and 10 point at the launch

The spec first removed `cerner-smart-app`. It stays (see **Changed 2026-12-09** above): it is the same SMART flow
run against Oracle Health's sandbox, with a client registered in Oracle Health's code console, and it does
both EHR launch and standalone patient launch. This task changes no code in it; it only places it next to
the dashboard's launch in the docs.

**Files:**
- Keep unchanged: `apps/cerner-smart-app/`, its `.werkmeister/services.yaml` entry, port `5174`
- Modify: `README.md`, `apps/cerner-smart-app/README.md` (create it if absent)
- Modify: `docs/05-security-smart.md`, `docs/10-ehr-embedded-production.md`

**Interfaces:**
- Consumes: Task 2's button, route and `createLaunch`; Task 1's `POST /ehr/launch`.
- Produces: no code.

- [ ] **Step 1: Check it still runs beside the system**

`pnpm demo` must still start it, or `pnpm --filter cerner-smart-app dev` must, on `5174`. smart-app runs with
`--strictPort` on `5173` (Review Focus 4), so the two never trade ports. In the smart-app service's `validate`,
add after the Playwright sentence: "In the full system (`pnpm demo`), Open in smart-app on a dashboard patient
page shows that patient."

- [ ] **Step 2: Record the vendor registration**

In `apps/cerner-smart-app/README.md`, under "Registration": the app's name in Oracle Health's code console,
the client type (public, PKCE), the redirect URIs, the scopes it asks for, which launches it supports (EHR,
standalone patient), the sandbox tenant (`ec2458f2-…`), and the date it was registered. No secrets. This is
what the vendor-sandbox demo walks through; it must survive anything else this plan changes.

- [ ] **Step 3: Check every link to it**

Run: `grep -rn "cerner-smart-app\|5174" --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=superpowers . ; echo exit=$?`
Expected: hits in `README.md`, `.werkmeister/services.yaml` and the app itself. Each one must still be true
after Steps 4 to 6.

- [ ] **Step 4: README**

- App table: keep the `cerner-smart-app` row and say what it is now: "the same SMART flow against Oracle
  Health's sandbox: a client registered in its code console, EHR and standalone patient launch". The
  `smart-app` row says it is launched from the dashboard's patient page (and still works with the public
  launcher).
- "Run it": keep `cerner-smart-app on :5174` and its Werkmeister service.
- Learning path §1 "Try it": add first the system way (`pnpm demo`, sign in, a patient page, **Open in
  smart-app**), then the existing launcher way.
- Learning path §2: keep the heading, the link to the [Cerner SMART tutorial](https://engineering.cerner.com/smart-on-fhir-tutorial/)
  and the app paragraph. Add one sentence: this is the step 1 flow with a real vendor as the authorization
  server instead of `smart-auth`; module 10's vendor differences say what changes.

- [ ] **Step 5: Docs module 05**

- "Step by step: the EHR launch", step 1: say who makes the `launch` value — the EHR's server asks the
  authorization server for it, naming the patient and the user, and only then opens the app. Link
  [route.ts](../apps/care-dashboard/src/app/patients/[id]/launch/route.ts) and smart-auth's `POST /ehr/launch`
  in [server.ts](../apps/smart-auth/src/server.ts).
- "Try it", new item 7, "Launch smart-app from the dashboard": the steps of Task 2's browser test, done by hand; what to find in the
  Network tab (`patients/<id>/launch` 303 → `launch.html?iss&launch` → `smart-configuration` → `authorize` →
  `index.html?code` → `token` → `Patient/<id>`); read the `token` response's `patient` and compare it with
  the dashboard URL. Then two short paragraphs: **Why the dashboard mints the launch** (a launch names a
  patient; if anyone could mint one, anyone could aim the app at any record — so only the EHR's server, with
  its secret, can, and each launch works once for one app) and **Why smart-app needs CORS and the dashboard
  does not** (smart-app is a public client running in the browser on another origin, so its calls to smart-auth
  are cross-origin; the dashboard exchanges its code server to server).
- "Try it", new item 8, "The same launch against a vendor": run [apps/cerner-smart-app](../apps/cerner-smart-app)
  against Oracle Health's sandbox and compare its `smart-configuration` and `token` response with item 7's.
- Item 5 still works unchanged in substance; update its first printed step to "the EHR asks for a launch".

- [ ] **Step 6: Docs module 10**

- "Try it: a coding track in this repo": a new first paragraph, before the numbered list: the system's EHR
  launch — the care dashboard plays the EHR and opens [apps/smart-app](../apps/smart-app) for the open patient
  (module 05, Try it 7); the exercises below extend it. For the same flow against a vendor sandbox, point at
  [apps/cerner-smart-app](../apps/cerner-smart-app) (Oracle Health) and Epic's sandbox as vendor-difference
  practice. A second vendor app, for Epic, is planned in
  [the EHR integration handoff](handoff-ehr-integration-evidence.md); build it on this one's model.
- Exercise 3 (tenant configuration) now has a concrete target: `SMART_APP_URL` and smart-auth's registered
  clients; say so in one clause.

- [ ] **Step 7: Run the whole suite and check the links**

Run: `pnpm test && pnpm lint`
Expected: every turbo task passes, including `cerner-smart-app`'s. Open each new link in 05, 10 and the
READMEs in the editor preview and check the target file exists.

- [ ] **Step 8: Commit**

```bash
git add README.md apps/cerner-smart-app/README.md docs/05-security-smart.md docs/10-ehr-embedded-production.md apps/smart-app
git commit -m "docs: keep cerner-smart-app as the vendor-sandbox app; docs 05 and 10 walk the dashboard's EHR launch"
```
