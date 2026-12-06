import { createHash, generateKeyPairSync, randomBytes, sign, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { patientId } from "kafka-pipeline/src/events.ts";

// The SMART App Launch authorization server (https://hl7.org/fhir/smart-app-launch/) for the system's FHIR
// server, and the gateway in front of it: /fhir checks the access token's scopes and patient compartment, then
// forwards to fhir-server, which only listens on localhost. It shows the EHR launch: launch -> discovery ->
// authorize (PKCE) -> code -> token -> FHIR calls limited by the granted scopes -> refresh.

// shortcut: one hard-coded public client; real servers register clients ahead of time.
export const CLIENT = {
  client_id: "demo-app",
  redirect_uri: "http://localhost/callback",
  launch_url: "http://localhost/launch",
};
// The care dashboard signs its clinicians in here. It is a confidential client: it runs on a server, so it can
// keep a secret, and proves who it is at the token endpoint with HTTP Basic (client_secret_basic).
export const DASHBOARD_CLIENT = {
  client_id: "care-dashboard",
  redirect_uri: "http://localhost:3006/auth/callback",
};
// Sign-in only: who the user is, not access to any patient's data.
const SIGN_IN_SCOPES = ["openid", "fhirUser"];
// shortcut: demo users with no password; a real IdP authenticates them, add one when the app leaves localhost
// shortcut: Practitioner/<id> is not in fhir_resource (Synthea's bundles here carry none); serve it when an app reads fhirUser
export const DEMO_USERS = [
  { id: "pr-1", name: "Dr. Alex Rivera" },
  { id: "pr-2", name: "Sam Chen, RN" },
];
type User = (typeof DEMO_USERS)[number];
// The simulated user unchecks medications on the approval screen, so this scope is never granted.
export const DENIED_BY_USER = ["patient/MedicationRequest.rs"];

// The server's signing key for id_tokens; its public half is published at /jwks.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "demo-key", alg: "RS256", use: "sig" };

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");
function signJwt(claims: object) {
  const input = `${b64url(JSON.stringify({ alg: "RS256", kid: jwk.kid, typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
  return `${input}.${b64url(sign("sha256", Buffer.from(input), privateKey))}`;
}

type LaunchContext = { patient: string; encounter?: string };
// What a code or refresh token stands for: the client it was issued to, the granted scope, and either an EHR
// launch's patient or a signed-in user.
type Context = { client_id: string; scope: string; patient?: string; encounter?: string; user?: User; nonce?: string };
type Grant = Context & { challenge: string; redirect_uri: string; expires: number };
type Token = { scope: string[]; patient?: string; expires: number };
const launches = new Map<string, LaunchContext>();
const logins = new Map<string, Omit<Grant, "user"> & { state: string }>();
const codes = new Map<string, Grant>();
const accessTokens = new Map<string, Token>();
const refreshTokens = new Map<string, Context>();
const random = () => randomBytes(16).toString("base64url");

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}
const redirect = (res: ServerResponse, to: string) => send(res, 302, undefined, { Location: to });
const oauthError = (res: ServerResponse, status: number, error: string, error_description: string) =>
  send(res, status, { error, error_description });

async function readForm(req: IncomingMessage) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return new URLSearchParams(raw);
}

function authorize(res: ServerResponse, q: URLSearchParams, fhirBase: string) {
  const client = [CLIENT, DASHBOARD_CLIENT].find((c) => c.client_id === q.get("client_id"));
  // Never redirect to an unregistered redirect_uri: that would hand the code to an attacker.
  if (!client || q.get("redirect_uri") !== client.redirect_uri)
    return oauthError(res, 400, "invalid_request", "unknown client_id or redirect_uri");
  const state = q.get("state") ?? "";
  const back = (params: Record<string, string>) =>
    redirect(res, `${client.redirect_uri}?${new URLSearchParams({ ...params, state })}`);
  if (q.get("response_type") !== "code") return back({ error: "unsupported_response_type" });
  if (q.get("aud") !== fhirBase)
    return back({ error: "invalid_request", error_description: "aud must be the FHIR base" });
  if (q.get("code_challenge_method") !== "S256" || !q.get("code_challenge"))
    return back({ error: "invalid_request", error_description: "PKCE with S256 is required" });
  const requested = (q.get("scope") ?? "").split(" ").filter(Boolean);
  const pending = {
    client_id: client.client_id,
    challenge: q.get("code_challenge") ?? "",
    redirect_uri: client.redirect_uri,
    expires: Date.now() + 60_000,
  };

  if (client === DASHBOARD_CLIENT) {
    if (!requested.includes("openid"))
      return back({ error: "invalid_scope", error_description: "sign-in needs the openid scope" });
    const login = random();
    logins.set(login, {
      ...pending,
      scope: requested.filter((s) => SIGN_IN_SCOPES.includes(s)).join(" "),
      ...(q.get("nonce") ? { nonce: q.get("nonce") ?? "" } : {}),
      state,
      expires: Date.now() + 5 * 60_000,
    });
    return loginPage(res, login);
  }

  const context = launches.get(q.get("launch") ?? "");
  // EHR launch only: the launch is what tells this server which patient the app is for.
  if (!requested.includes("launch") || !context)
    return back({ error: "invalid_request", error_description: "EHR launch only: a known launch is required" });

  // shortcut: no login or approval screen; the "user" approves everything except DENIED_BY_USER.
  const granted = requested.filter((s) => !DENIED_BY_USER.includes(s));
  const code = random();
  codes.set(code, { ...pending, scope: granted.join(" "), ...context });
  back({ code });
}

// The sign-in page: pick one of the demo clinicians. The login id ties the answer to the authorize request.
function loginPage(res: ServerResponse, login: string) {
  const choices = DEMO_USERS.map(
    (u, i) => `<label><input type="radio" name="user" value="${u.id}"${i ? "" : " checked"}> ${u.name}</label><br>`,
  ).join("\n");
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign in</title></head>
<body style="font-family: system-ui; max-width: 28rem; margin: 4rem auto">
<h1>Sign in to the care dashboard</h1>
<form method="post" action="/login">
<input type="hidden" name="login" value="${login}">
<fieldset><legend>Choose a demo clinician</legend>
${choices}
</fieldset>
<p><button type="submit">Sign in</button></p>
</form></body></html>`);
}

async function login(req: IncomingMessage, res: ServerResponse) {
  const form = await readForm(req);
  const pending = logins.get(form.get("login") ?? "");
  logins.delete(form.get("login") ?? ""); // a sign-in page answers once
  const user = DEMO_USERS.find((u) => u.id === form.get("user"));
  if (!pending || pending.expires < Date.now())
    return oauthError(res, 400, "invalid_request", "unknown or expired sign-in");
  if (!user) return oauthError(res, 400, "invalid_request", "unknown user");
  const { state, ...grant } = pending;
  const code = random();
  codes.set(code, { ...grant, user, expires: Date.now() + 60_000 });
  redirect(res, `${grant.redirect_uri}?${new URLSearchParams({ code, state })}`);
}

function issueTokens(res: ServerResponse, base: string, ctx: Context) {
  const scopes = ctx.scope.split(" ");
  const access_token = random();
  accessTokens.set(access_token, { scope: scopes, patient: ctx.patient, expires: Date.now() + 3600_000 });
  const now = Math.floor(Date.now() / 1000);
  const body: Record<string, unknown> = {
    access_token,
    token_type: "Bearer",
    expires_in: 3600,
    scope: ctx.scope,
    ...(ctx.patient ? { patient: ctx.patient, need_patient_banner: false } : {}),
    ...(ctx.encounter ? { encounter: ctx.encounter } : {}),
  };
  const user = ctx.user ?? { id: "pr-1" };
  if (scopes.includes("openid") && scopes.includes("fhirUser"))
    body.id_token = signJwt({
      iss: `${base}/fhir`,
      sub: user.id,
      aud: ctx.client_id,
      iat: now,
      exp: now + 300,
      ...(ctx.user ? { name: ctx.user.name } : {}),
      ...(ctx.nonce ? { nonce: ctx.nonce } : {}),
      fhirUser: `${base}/fhir/Practitioner/${user.id}`,
    });
  if (scopes.includes("offline_access") || scopes.includes("online_access")) {
    body.refresh_token = random();
    refreshTokens.set(body.refresh_token as string, ctx);
  }
  send(res, 200, body);
}

// Which client is calling the token endpoint: the confidential dashboard must prove itself with its secret
// (HTTP Basic); the public demo app only names itself.
function clientFor(req: IncomingMessage, form: URLSearchParams, dashboardSecret: string) {
  const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "");
  if (basic) {
    const [id, secret] = Buffer.from(basic[1], "base64").toString().split(":");
    const a = Buffer.from(secret ?? "");
    const b = Buffer.from(dashboardSecret);
    return id === DASHBOARD_CLIENT.client_id && a.length === b.length && timingSafeEqual(a, b) ? id : undefined;
  }
  return form.get("client_id") === CLIENT.client_id ? CLIENT.client_id : undefined;
}

async function token(req: IncomingMessage, res: ServerResponse, base: string, dashboardSecret: string) {
  const form = await readForm(req);
  const clientId = clientFor(req, form, dashboardSecret);
  if (!clientId) return oauthError(res, 401, "invalid_client", "unknown client or wrong secret");
  const grantType = form.get("grant_type");

  if (grantType === "authorization_code") {
    const grant = codes.get(form.get("code") ?? "");
    codes.delete(form.get("code") ?? ""); // a code works once, even if this request fails
    if (!grant || grant.expires < Date.now() || grant.client_id !== clientId)
      return oauthError(res, 400, "invalid_grant", "unknown, used or expired code, or issued to another client");
    if (form.get("redirect_uri") !== grant.redirect_uri)
      return oauthError(res, 400, "invalid_grant", "redirect_uri differs from the authorize request");
    const challenge = createHash("sha256")
      .update(form.get("code_verifier") ?? "")
      .digest("base64url");
    if (challenge !== grant.challenge) return oauthError(res, 400, "invalid_grant", "code_verifier does not match");
    return issueTokens(res, base, grant);
  }
  if (grantType === "refresh_token") {
    const ctx = refreshTokens.get(form.get("refresh_token") ?? "");
    if (!ctx || ctx.client_id !== clientId) return oauthError(res, 400, "invalid_grant", "unknown refresh_token");
    return issueTokens(res, base, ctx);
  }
  oauthError(res, 400, "unsupported_grant_type", "use authorization_code or refresh_token");
}

const outcome = (res: ServerResponse, status: number, code: string, diagnostics: string) =>
  send(res, status, { resourceType: "OperationOutcome", issue: [{ severity: "error", code, diagnostics }] });

// fhir-server's own URLs (next links, fullUrls) point at the upstream; clients must only ever see this gateway.
const rewrite = (body: string, upstream: string, base: string) => body.replaceAll(upstream, `${base}/fhir`);

// Allow a read of `type` when a patient/ scope covers it, only inside the launch patient's compartment.
async function gateway(req: IncomingMessage, res: ServerResponse, url: URL, base: string, upstream: string) {
  const forward = async (path: string) => {
    try {
      const up = await fetch(`${upstream}${path}`, { headers: { Accept: "application/fhir+json" } });
      return { status: up.status, etag: up.headers.get("etag"), body: rewrite(await up.text(), upstream, base) };
    } catch {
      return undefined;
    }
  };
  const reply = (up: Awaited<ReturnType<typeof forward>>) => {
    if (!up) return outcome(res, 502, "transient", "the FHIR server is not reachable");
    res.writeHead(up.status, {
      "Content-Type": "application/fhir+json",
      "Cache-Control": "no-store",
      ...(up.etag ? { ETag: up.etag } : {}),
    });
    res.end(up.body);
  };

  const [, , type, id] = url.pathname.split("/"); // /fhir/<type>/<id>
  if (req.method === "GET" && type === "metadata") return reply(await forward("/metadata"));

  const auth = req.headers.authorization ?? "";
  const tok = accessTokens.get(auth.replace(/^Bearer /, ""));
  if (!tok || tok.expires < Date.now()) return send(res, 401, undefined, { "WWW-Authenticate": "Bearer" });
  // shortcut: read-only; patient/*.c and *.u scopes are not granted yet, add them when an app needs to write
  if (req.method !== "GET") return outcome(res, 405, "not-supported", "this gateway is read-only");
  // SMART v2 (.r read, .s search, .rs both) and v1 (.read), for this type or the patient/* wildcard.
  const need = id ? "r" : "s";
  const allowed = tok.scope.some((s) => {
    const m = /^patient\/([A-Za-z]+|\*)\.(read|[cruds]+)$/.exec(s);
    return !!m && (m[1] === type || m[1] === "*") && (m[2] === "read" || m[2].includes(need));
  });
  if (!allowed) return outcome(res, 403, "forbidden", `no scope to ${id ? "read" : "search"} ${type}`);
  // patient/ scopes only mean something with a launch patient; a sign-in token has neither.
  const patient = tok.patient;
  if (!patient) return outcome(res, 403, "forbidden", "this token has no patient context");

  if (id) {
    const up = await forward(`/${type}/${id}`);
    // Outside the compartment looks like "not found", so the app cannot probe for other patients' ids.
    if (up?.status === 200 && patientId(JSON.parse(up.body)) !== patient)
      return outcome(res, 404, "not-found", `${type}/${id} not found`);
    return reply(up);
  }
  // The gateway sets patient= itself: a search can never reach past the launch patient, whatever the app sent.
  const params = new URLSearchParams(url.search);
  const asked = params.get("patient");
  if (asked && asked !== patient)
    return outcome(res, 403, "forbidden", "patient/ scopes cover the launch patient only");
  params.set("patient", patient);
  reply(await forward(`/${type}?${params}`));
}

export function createAuthHandler(opts: { upstream: string; dashboardSecret?: string }) {
  // shortcut: a dev default secret; set DASHBOARD_CLIENT_SECRET in any shared deployment
  const secret = opts.dashboardSecret ?? process.env.DASHBOARD_CLIENT_SECRET ?? "dev-dashboard-secret";
  return (req: IncomingMessage, res: ServerResponse) => handle(req, res, opts.upstream, secret);
}

async function handle(req: IncomingMessage, res: ServerResponse, upstream: string, dashboardSecret: string) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const base = `http://${req.headers.host}`;
  const path = url.pathname;
  if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true });

  // The EHR side: a clinician clicks the app, so the EHR opens its launch URL with iss and launch.
  if (req.method === "GET" && path === "/ehr/launch") {
    const patient = url.searchParams.get("patient");
    if (!patient) return oauthError(res, 400, "invalid_request", "launch needs ?patient=<id>: the EHR's open patient");
    const launch = random();
    const encounter = url.searchParams.get("encounter") ?? undefined;
    launches.set(launch, { patient, ...(encounter ? { encounter } : {}) });
    return redirect(res, `${CLIENT.launch_url}?${new URLSearchParams({ iss: `${base}/fhir`, launch })}`);
  }
  if (req.method === "GET" && path === "/fhir/.well-known/smart-configuration")
    return send(res, 200, {
      issuer: `${base}/fhir`,
      jwks_uri: `${base}/jwks`,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
      scopes_supported: ["openid", "fhirUser", "launch", "offline_access", "patient/*.rs"],
      capabilities: [
        "launch-ehr",
        "client-public",
        "client-confidential-symmetric",
        "context-ehr-patient",
        "context-ehr-encounter",
        "sso-openid-connect",
        "permission-v2",
        "permission-offline",
      ],
    });
  if (req.method === "GET" && path === "/jwks") return send(res, 200, { keys: [jwk] });
  if (req.method === "GET" && path === "/authorize") return authorize(res, url.searchParams, `${base}/fhir`);
  if (req.method === "POST" && path === "/login") return login(req, res);
  if (req.method === "POST" && path === "/token") return token(req, res, base, dashboardSecret);
  if (path.startsWith("/fhir/")) return gateway(req, res, url, base, upstream);
  send(res, 404, { error: "not found" });
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3005);
  const upstream = process.env.FHIR_UPSTREAM ?? "http://127.0.0.1:3007/fhir";
  createServer(createAuthHandler({ upstream })).listen(port, () =>
    console.log(`SMART auth server on http://localhost:${port} — run \`pnpm demo\` to walk an EHR launch`),
  );
}
