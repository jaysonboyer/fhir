import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createHandler as createFhirHandler } from "fhir-server/src/server.ts";
import { memoryStore, type Resource } from "fhir-server/src/store.ts";
import { CLIENT, createAuthHandler, DASHBOARD_CLIENT, DEMO_USERS } from "./server.ts";

type T = { after: (fn: () => void) => void };
async function listen(t: T, handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler).listen(0);
  t.after(() => server.close());
  await new Promise((r) => server.once("listening", r));
  return `http://localhost:${(server.address() as AddressInfo).port}`;
}

// The data the gateway guards: patient 123 (the launch patient) and patient 999, served by a real fhir-server
// handler over a memory store.
const SEED: Resource[] = [
  { resourceType: "Patient", id: "123", name: [{ given: ["Jane"], family: "Smith" }], birthDate: "1980-02-15" },
  { resourceType: "Patient", id: "999", name: [{ given: ["Other"], family: "Person" }] },
  {
    resourceType: "Observation",
    id: "obs-1",
    status: "final",
    code: { coding: [{ system: "http://loinc.org", code: "4548-4", display: "Hemoglobin A1c" }] },
    subject: { reference: "Patient/123" },
    valueQuantity: { value: 6.1, unit: "%" },
  },
  {
    resourceType: "Observation",
    id: "obs-2",
    status: "final",
    code: { coding: [{ system: "http://loinc.org", code: "8867-4", display: "Heart rate" }] },
    subject: { reference: "Patient/999" },
    valueQuantity: { value: 64, unit: "/min" },
  },
  {
    resourceType: "MedicationRequest",
    id: "med-1",
    status: "active",
    intent: "order",
    medicationCodeableConcept: { text: "Metformin 500 mg" },
    subject: { reference: "Patient/123" },
  },
];

const SECRET = "test-dashboard-secret";

async function start(t: T, seed: Resource[] = SEED, upstream?: string) {
  const fhir = upstream ?? `${await listen(t, createFhirHandler(memoryStore(seed)))}/fhir`;
  return listen(t, createAuthHandler({ upstream: fhir, dashboardSecret: SECRET }));
}

const location = async (url: string) =>
  new URL((await fetch(url, { redirect: "manual" })).headers.get("location") ?? "");
const verifier = "a-test-verifier-that-is-long-enough-for-pkce-0123456789";
const challenge = createHash("sha256").update(verifier).digest("base64url");
const scope =
  "launch openid fhirUser offline_access patient/Patient.rs patient/Observation.rs patient/MedicationRequest.rs";

async function authorize(base: string, overrides: Record<string, string> = {}) {
  const launch = (await location(`${base}/ehr/launch?patient=123&encounter=enc-456`)).searchParams.get("launch") ?? "";
  const params = {
    response_type: "code",
    client_id: CLIENT.client_id,
    redirect_uri: CLIENT.redirect_uri,
    scope,
    launch,
    state: "s1",
    aud: `${base}/fhir`,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...overrides,
  };
  return fetch(`${base}/authorize?${new URLSearchParams(params)}`, { redirect: "manual" });
}

const token = (base: string, params: Record<string, string>) =>
  fetch(`${base}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT.client_id, ...params }),
  });

async function getTokens(base: string) {
  const callback = new URL((await authorize(base)).headers.get("location") ?? "");
  const code = callback.searchParams.get("code") ?? "";
  const exchange = {
    grant_type: "authorization_code",
    code,
    redirect_uri: CLIENT.redirect_uri,
    code_verifier: verifier,
  };
  return { code, exchange, res: await token(base, exchange) };
}

test("EHR launch: code with state, token with launch context, denied scope dropped", async (t) => {
  const base = await start(t);
  const callback = new URL((await authorize(base)).headers.get("location") ?? "");
  assert.equal(callback.origin + callback.pathname, CLIENT.redirect_uri);
  assert.equal(callback.searchParams.get("state"), "s1");

  const { res } = await getTokens(base);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.patient, "123");
  assert.equal(body.encounter, "enc-456");
  assert.ok(!body.scope.includes("MedicationRequest"));
  assert.ok(body.id_token.split(".").length === 3 && body.refresh_token);
});

test("authorize rejects unknown redirect_uri without redirecting, and errors redirect back with state", async (t) => {
  const base = await start(t);
  const evil = await authorize(base, { redirect_uri: "http://evil.example/cb" });
  assert.equal(evil.status, 400);
  assert.equal(evil.headers.get("location"), null);

  const noPkce = new URL((await authorize(base, { code_challenge_method: "plain" })).headers.get("location") ?? "");
  assert.equal(noPkce.searchParams.get("error"), "invalid_request");
  assert.equal(noPkce.searchParams.get("state"), "s1");
  const wrongAud = new URL((await authorize(base, { aud: "http://other/fhir" })).headers.get("location") ?? "");
  assert.equal(wrongAud.searchParams.get("error"), "invalid_request");
});

test("token endpoint: wrong verifier, replayed code, refresh", async (t) => {
  const base = await start(t);
  const callback = new URL((await authorize(base)).headers.get("location") ?? "");
  const code = callback.searchParams.get("code") ?? "";
  const bad = await token(base, {
    grant_type: "authorization_code",
    code,
    redirect_uri: CLIENT.redirect_uri,
    code_verifier: "wrong",
  });
  assert.equal((await bad.json()).error, "invalid_grant");

  const { exchange, res } = await getTokens(base);
  const tokens = await res.json();
  assert.equal((await (await token(base, exchange)).json()).error, "invalid_grant"); // replay

  const refreshed = await token(base, { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(refreshed.status, 200);
  assert.notEqual((await refreshed.json()).access_token, tokens.access_token);
});

test("FHIR access follows granted scopes and the patient compartment", async (t) => {
  const base = await start(t);
  const tokens = await (await getTokens(base)).res.json();
  const get = (path: string, auth = `Bearer ${tokens.access_token}`) =>
    fetch(`${base}/fhir/${path}`, { headers: { Authorization: auth } });

  assert.equal((await get("Patient/123")).status, 200);
  assert.equal((await (await get("Observation?patient=123")).json()).total, 1); // obs-2 belongs to patient 999
  assert.equal((await get("MedicationRequest?patient=123")).status, 403);
  assert.equal((await get("Patient/999")).status, 404);
  assert.equal((await get("Patient/123", "Bearer made-up")).status, 401);
});

async function launchToken(base: string) {
  return (await (await getTokens(base)).res.json()).access_token as string;
}
const bearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });

test("launch without a patient is 400", async (t) => {
  const base = await start(t);
  assert.equal((await fetch(`${base}/ehr/launch`, { redirect: "manual" })).status, 400);
});

test("search without patient= returns only the launch patient", async (t) => {
  const base = await start(t);
  const bundle = await (await fetch(`${base}/fhir/Observation`, bearer(await launchToken(base)))).json();
  const subjects = bundle.entry.map(
    (e: { resource: { subject: { reference: string } } }) => e.resource.subject.reference,
  );
  assert.deepEqual(subjects, ["Patient/123"]);
});

test("a search naming another patient is 403", async (t) => {
  const base = await start(t);
  assert.equal((await fetch(`${base}/fhir/Observation?patient=999`, bearer(await launchToken(base)))).status, 403);
});

test("next links point back at the gateway", async (t) => {
  const many: Resource[] = Array.from({ length: 25 }, (_, i) => ({
    resourceType: "Observation",
    id: `m${i}`,
    subject: { reference: "Patient/123" },
  }));
  const base = await start(t, [...SEED, ...many]);
  const token = await launchToken(base);
  const bundle = await (await fetch(`${base}/fhir/Observation?_count=10`, bearer(token))).json();
  const next = bundle.link.find((l: { relation: string }) => l.relation === "next")?.url as string;
  assert.ok(next.startsWith(`${base}/fhir/Observation?`), next);
  assert.equal((await fetch(next, bearer(token))).status, 200);
});

test("writes are refused", async (t) => {
  const base = await start(t);
  const res = await fetch(`${base}/fhir/Observation`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await launchToken(base)}`, "Content-Type": "application/fhir+json" },
    body: JSON.stringify({ resourceType: "Observation", subject: { reference: "Patient/123" } }),
  });
  assert.equal(res.status, 405);
});

test("upstream down is 502", async (t) => {
  const base = await start(t, SEED, "http://127.0.0.1:1/fhir");
  assert.equal((await fetch(`${base}/fhir/Patient/123`, bearer(await launchToken(base)))).status, 502);
});

test("metadata is forwarded without a token", async (t) => {
  const base = await start(t);
  assert.equal((await (await fetch(`${base}/fhir/metadata`)).json()).resourceType, "CapabilityStatement");
});

test("a patient/*.rs grant reads every type for the launch patient", async (t) => {
  const base = await start(t);
  const callback = new URL((await authorize(base, { scope: "launch patient/*.rs" })).headers.get("location") ?? "");
  const res = await token(base, {
    grant_type: "authorization_code",
    code: callback.searchParams.get("code") ?? "",
    redirect_uri: CLIENT.redirect_uri,
    code_verifier: verifier,
  });
  const { access_token } = await res.json();
  assert.equal((await fetch(`${base}/fhir/Patient/123`, bearer(access_token))).status, 200);
  assert.equal((await fetch(`${base}/fhir/MedicationRequest`, bearer(access_token))).status, 200);
});

test("v2 .r allows a read but not a search, .s the reverse", async (t) => {
  const base = await start(t);
  const callback = new URL(
    (await authorize(base, { scope: "launch patient/Patient.r patient/Observation.s" })).headers.get("location") ?? "",
  );
  const res = await token(base, {
    grant_type: "authorization_code",
    code: callback.searchParams.get("code") ?? "",
    redirect_uri: CLIENT.redirect_uri,
    code_verifier: verifier,
  });
  const { access_token } = await res.json();
  assert.equal((await fetch(`${base}/fhir/Patient/123`, bearer(access_token))).status, 200);
  assert.equal((await fetch(`${base}/fhir/Patient`, bearer(access_token))).status, 403);
  assert.equal((await fetch(`${base}/fhir/Observation`, bearer(access_token))).status, 200);
  assert.equal((await fetch(`${base}/fhir/Observation/obs-1`, bearer(access_token))).status, 403);
});

// The dashboard's clinician sign-in: a confidential client, no EHR launch, a "pick a clinician" page.
const basic = (secret = SECRET, id = DASHBOARD_CLIENT.client_id) =>
  `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;

function dashboardAuthorize(base: string, overrides: Record<string, string> = {}) {
  const params = {
    response_type: "code",
    client_id: DASHBOARD_CLIENT.client_id,
    redirect_uri: DASHBOARD_CLIENT.redirect_uri,
    scope: "openid fhirUser",
    state: "s2",
    nonce: "n-1",
    aud: `${base}/fhir`,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...overrides,
  };
  return fetch(`${base}/authorize?${new URLSearchParams(params)}`, { redirect: "manual" });
}

const postLogin = (base: string, login: string, user: string) =>
  fetch(`${base}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ login, user }),
    redirect: "manual",
  });

const loginId = (html: string) => /name="login" value="([^"]+)"/.exec(html)?.[1] ?? "";

async function signIn(base: string, overrides: Record<string, string> = {}, user = "pr-2") {
  const page = await (await dashboardAuthorize(base, overrides)).text();
  return new URL((await postLogin(base, loginId(page), user)).headers.get("location") ?? "");
}

const dashboardToken = (base: string, code: string, auth?: string, extra: Record<string, string> = {}) =>
  fetch(`${base}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...(auth ? { Authorization: auth } : {}) },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: DASHBOARD_CLIENT.redirect_uri,
      code_verifier: verifier,
      ...extra,
    }),
  });

const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());

test("dashboard sign-in returns an id_token naming the clinician", async (t) => {
  const base = await start(t);
  const callback = await signIn(base);
  assert.equal(callback.origin + callback.pathname, DASHBOARD_CLIENT.redirect_uri);
  assert.equal(callback.searchParams.get("state"), "s2");
  const res = await dashboardToken(base, callback.searchParams.get("code") ?? "", basic());
  assert.equal(res.status, 200);
  const body = await res.json();
  const id = claims(body.id_token);
  assert.equal(id.sub, "pr-2");
  assert.equal(id.name, "Sam Chen, RN");
  assert.equal(id.nonce, "n-1");
  assert.equal(id.aud, "care-dashboard");
  assert.equal(id.iss, `${base}/fhir`);
  assert.equal(id.fhirUser, `${base}/fhir/Practitioner/pr-2`);
  assert.equal(body.patient, undefined);
  assert.equal(body.refresh_token, undefined);
});

test("the dashboard gets sign-in scopes only", async (t) => {
  const base = await start(t);
  const callback = await signIn(base, { scope: "openid fhirUser launch patient/*.rs offline_access" });
  const body = await (await dashboardToken(base, callback.searchParams.get("code") ?? "", basic())).json();
  assert.equal(body.scope, "openid fhirUser");
  assert.equal(body.patient, undefined);
  assert.equal(body.refresh_token, undefined);
});

test("the dashboard's code needs its secret", async (t) => {
  const base = await start(t);
  const code = async () => (await signIn(base)).searchParams.get("code") ?? "";
  const none = await dashboardToken(base, await code());
  assert.equal(none.status, 401);
  assert.equal((await none.json()).error, "invalid_client");
  assert.equal((await dashboardToken(base, await code(), basic("wrong"))).status, 401);
  const asDemoApp = await dashboardToken(base, await code(), undefined, { client_id: CLIENT.client_id });
  assert.equal(asDemoApp.status, 400);
  assert.equal((await asDemoApp.json()).error, "invalid_grant");
});

test("a login page id works once", async (t) => {
  const base = await start(t);
  const login = loginId(await (await dashboardAuthorize(base)).text());
  assert.equal((await postLogin(base, login, "pr-1")).status, 302);
  assert.equal((await postLogin(base, login, "pr-1")).status, 400);
  const fresh = loginId(await (await dashboardAuthorize(base)).text());
  assert.equal((await postLogin(base, fresh, "nobody")).status, 400);
});

test("sign-in without openid is refused", async (t) => {
  const base = await start(t);
  const back = new URL((await dashboardAuthorize(base, { scope: "fhirUser" })).headers.get("location") ?? "");
  assert.equal(back.searchParams.get("error"), "invalid_scope");
  assert.equal(back.searchParams.get("state"), "s2");
});

test("the sign-in page lists the demo clinicians", async (t) => {
  const base = await start(t);
  const res = await dashboardAuthorize(base);
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("content-type")?.startsWith("text/html"));
  const html = await res.text();
  for (const user of DEMO_USERS) assert.ok(html.includes(user.name), user.name);
});

test("the dashboard's token reads no FHIR", async (t) => {
  const base = await start(t);
  const callback = await signIn(base);
  const { access_token } = await (await dashboardToken(base, callback.searchParams.get("code") ?? "", basic())).json();
  assert.equal((await fetch(`${base}/fhir/Patient`, bearer(access_token))).status, 403);
});
