import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createAuthHandler } from "smart-auth/src/server.ts";
import { safeReturnTo, seal, unseal, verifyIdToken } from "./auth.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = [{ ...publicKey.export({ format: "jwk" }), kid: "k1" }];
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
const now = Date.now();
const good = {
  iss: "http://localhost:3005/fhir",
  aud: "care-dashboard",
  sub: "pr-1",
  nonce: "n-1",
  name: "Dr. Alex Rivera",
  fhirUser: "http://localhost:3005/fhir/Practitioner/pr-1",
  iat: Math.floor(now / 1000),
  exp: Math.floor(now / 1000) + 300,
};
const expect = { issuer: good.iss, audience: good.aud, nonce: good.nonce };

function jwt(claims: object, header: object = { alg: "RS256", kid: "k1" }, key = privateKey) {
  const input = `${b64(header)}.${b64(claims)}`;
  return `${input}.${sign("sha256", Buffer.from(input), key).toString("base64url")}`;
}

test("verifyIdToken accepts a token signed by the key", () => {
  assert.deepEqual(verifyIdToken(jwt(good), keys, expect, now), { fhirUser: good.fhirUser, name: good.name });
});

test("verifyIdToken refuses", () => {
  assert.throws(() => verifyIdToken(jwt(good, undefined, other.privateKey), keys, expect, now), /signature/);
  assert.throws(() => verifyIdToken(`${b64({ alg: "none", kid: "k1" })}.${b64(good)}.`, keys, expect, now), /alg/);
  assert.throws(() => verifyIdToken(jwt(good, { alg: "RS256", kid: "k9" }), keys, expect, now), /kid/);
  assert.throws(() => verifyIdToken(jwt({ ...good, iss: "http://evil/fhir" }), keys, expect, now), /iss/);
  assert.throws(() => verifyIdToken(jwt({ ...good, aud: "demo-app" }), keys, expect, now), /aud/);
  assert.throws(() => verifyIdToken(jwt({ ...good, exp: good.iat - 1 }), keys, expect, now), /exp/);
  assert.throws(() => verifyIdToken(jwt({ ...good, nonce: "n-2" }), keys, expect, now), /nonce/);
  assert.throws(() => verifyIdToken("not-a-jwt", keys, expect, now));
});

test("sealed values round-trip and resist tampering", () => {
  const sealed = seal({ fhirUser: "x", name: "y" }, "secret", 60, "session", now);
  assert.deepEqual(unseal(sealed, "secret", "session", now), {
    fhirUser: "x",
    name: "y",
    exp: Math.floor(now / 1000) + 60,
  });
  const [payload, mac] = sealed.split(".");
  const flipped = `${payload.slice(0, -1)}${payload.at(-1) === "A" ? "B" : "A"}.${mac}`;
  assert.equal(unseal(flipped, "secret", "session", now), undefined);
  assert.equal(unseal(sealed, "another-secret", "session", now), undefined);
  assert.equal(unseal(sealed, "secret", "session", now + 61_000), undefined);
  assert.equal(unseal("garbage", "secret", "session", now), undefined);
  assert.equal(unseal(undefined, "secret", "session", now), undefined);
});

test("a sign-in cookie never counts as a session", () => {
  const tx = seal({ state: "s", nonce: "n", verifier: "v", returnTo: "/" }, "secret", 600, "tx", now);
  assert.equal(unseal(tx, "secret", "session", now), undefined);
});

test("returnTo stays on this site", () => {
  const site = "http://localhost:3006/auth/callback?code=c";
  assert.equal(safeReturnTo("/patients/1?x=1", site), "/patients/1?x=1");
  const bad = [
    "//evil.example",
    "https://evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    null,
    "",
  ];
  for (const raw of bad) assert.equal(safeReturnTo(raw, site), "/", JSON.stringify(raw));
});

test("a real smart-auth sign-in verifies", async (t) => {
  const server = createServer(createAuthHandler({ upstream: "http://127.0.0.1:1/fhir", dashboardSecret: "s" }));
  server.listen(0);
  t.after(() => server.close());
  await new Promise((r) => server.once("listening", r));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;

  const config = await (await fetch(`${base}/fhir/.well-known/smart-configuration`)).json();
  const verifier = randomBytes(32).toString("base64url");
  const nonce = "n-real";
  const page = await fetch(
    `${config.authorization_endpoint}?${new URLSearchParams({
      response_type: "code",
      client_id: "care-dashboard",
      redirect_uri: "http://localhost:3006/auth/callback",
      scope: "openid fhirUser",
      state: "st",
      nonce,
      aud: `${base}/fhir`,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    })}`,
  );
  const login = /name="login" value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
  const back = await fetch(`${base}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ login, user: "pr-1" }),
    redirect: "manual",
  });
  const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const tokens = await (
    await fetch(config.token_endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from("care-dashboard:s").toString("base64")}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "http://localhost:3006/auth/callback",
        code_verifier: verifier,
      }),
    })
  ).json();
  const { keys: published } = await (await fetch(config.jwks_uri)).json();
  const who = verifyIdToken(tokens.id_token, published, { issuer: config.issuer, audience: "care-dashboard", nonce });
  assert.equal(who.name, "Dr. Alex Rivera");
  assert.equal(who.fhirUser, `${base}/fhir/Practitioner/pr-1`);
});
