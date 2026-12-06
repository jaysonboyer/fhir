# Module 5: Security and SMART on FHIR

Specifications to check against: https://hl7.org/fhir/smart-app-launch/ (SMART App
Launch 2.2.0) and https://hl7.org/fhir/R4/security.html

## Concepts

### What problem this module covers

Module 3 showed how software requests data with HTTP. A real FHIR server holding real
patients answers only requests that carry proof of permission. The base FHIR
specification deliberately does not define how to get that proof. **SMART App Launch**
is the HL7 implementation guide that does, and it is the security model nearly every US
EHR uses for its FHIR API. This rests on US certification rules (module 7) requiring it.

The current published version is SMART App Launch 2.2.0. US certification rules have
referenced version 2.0.0 as the required baseline. Both facts rest on the searches
recorded in module 7.

### OAuth 2.0 in plain terms

SMART is built on **OAuth 2.0**, a general web standard for letting one piece of software
act on a user's behalf without seeing that user's password. The parts:

- The **client** is the app that wants data.
- The **authorization server** is the system that logs the user in and asks them to
  approve the app. In healthcare it is usually part of the EHR.
- The **resource server** is the FHIR server holding the data.
- An **access token** is a string the authorization server gives the client. The client
  sends it with each request in the header `Authorization: Bearer <token>`. The FHIR
  server checks it and allows or refuses the request.
- A **scope** is a permission written as text, such as "read this patient's
  observations". The app asks for scopes; the user and server decide which to grant.

SMART adds healthcare-specific pieces to OAuth: how the app learns which patient is
selected, scopes named after FHIR resources, and how the app finds the server's addresses.

### Step by step: the EHR launch

This is the flow the repo's app implements. The file names refer to
[apps/smart-app/src](../apps/smart-app/src).

1. **The EHR opens the app.** A clinician clicks the app inside the EHR. The EHR opens the
   app's launch page with two parameters: `iss` (the FHIR server's base URL) and
   `launch` (a short-lived value that identifies this particular launch).
   See [launch.ts](../apps/smart-app/src/launch.ts).
2. **Discovery.** The app requests `[iss]/.well-known/smart-configuration`, a JSON file
   that lists the server's `authorization_endpoint`, `token_endpoint` and supported
   features.
3. **Authorization request.** The app sends the browser to the `authorization_endpoint`
   with: `response_type=code`, its `client_id`, its `redirect_uri`, the requested
   `scope`, the `launch` value, a random `state` value, `aud` (the FHIR server URL), and
   PKCE values (below).
4. **The user approves.** The server may show a login and an approval screen. In an EHR
   launch, the clinician is usually already logged in.
5. **Redirect back with a code.** The server sends the browser back to the app's
   `redirect_uri` with a one-time `code` and the same `state`. The app checks that `state`
   matches what it sent, which protects against a forged redirect.
6. **Token exchange.** The app sends the `code` to the `token_endpoint` and receives a
   JSON response containing the `access_token`, `expires_in`, the granted `scope`, and
   **launch context**: for example `patient` (the selected patient's `id`) and
   `encounter`. It may also receive an `id_token` and a `refresh_token`.
   See [app.ts](../apps/smart-app/src/app.ts).
7. **FHIR requests.** The app calls the FHIR server with the access token.

```mermaid
sequenceDiagram
    actor User as Clinician
    participant EHR
    participant App as SMART app
    participant Auth as Authorization server
    participant FHIR as FHIR server
    User->>EHR: Open the app from the patient's chart
    EHR->>App: Open launch page with iss and launch
    App->>FHIR: GET [iss]/.well-known/smart-configuration
    FHIR-->>App: authorization_endpoint, token_endpoint, capabilities
    App->>Auth: Redirect browser to authorization_endpoint<br/>response_type=code, client_id, redirect_uri, scope,<br/>launch, state, aud, code_challenge
    Auth->>User: Login and approval (often skipped in an EHR launch)
    Auth-->>App: Redirect to redirect_uri with code and state
    Note over App: Check state matches what was sent
    App->>Auth: POST token_endpoint<br/>code, redirect_uri, client_id, code_verifier
    Auth-->>App: access_token, expires_in, scope, patient,<br/>encounter, id_token, refresh_token
    App->>FHIR: GET Patient/[patient] with Authorization: Bearer token
    FHIR-->>App: Patient resource
```

### The standalone launch

In a **standalone launch**, the user opens the app directly, outside the EHR, for example
a patient opening a health app on a phone. There is no `launch` parameter. The app
already knows which server to use, and asks for the scope `launch/patient` so that the
server shows a patient picker (or, for a patient user, uses their own record). The rest of
the flow is the same.

```mermaid
sequenceDiagram
    actor User as Patient or clinician
    participant App as SMART app
    participant Auth as Authorization server
    participant FHIR as FHIR server
    User->>App: Open the app directly, outside any EHR
    Note over App: The app already knows the FHIR base URL. There is no launch parameter.
    App->>FHIR: GET [base]/.well-known/smart-configuration
    FHIR-->>App: authorization_endpoint, token_endpoint
    App->>Auth: Redirect with scope launch/patient, state, aud, code_challenge
    Auth->>User: Login, patient picker, approval
    Auth-->>App: Redirect with code and state
    App->>Auth: POST token_endpoint with code and code_verifier
    Auth-->>App: access_token and patient
    App->>FHIR: FHIR requests with Bearer token
```

### Public and confidential clients

- A **public client** cannot keep a secret: a browser app or a mobile app, whose code
  anyone can inspect. It authenticates with nothing but its `client_id` and PKCE.
- A **confidential client** runs on a server that can keep a secret. It proves its
  identity at the token step, either with a shared secret (**confidential symmetric**) or,
  preferably, by signing a JWT with a private key (**confidential asymmetric**). A JWT
  (JSON Web Token) is a signed JSON message.

The repo's app is a public client. Its data standard forbids putting a client secret in
browser code, because anything shipped to the browser can be read by anyone.

### PKCE

**PKCE** (Proof Key for Code Exchange, pronounced "pixy") prevents a stolen authorization
code from being used. The app creates a random secret value, sends a hash of it with the
authorization request (`code_challenge`, method `S256`), and sends the original value
with the token request (`code_verifier`). Only the app that started the flow knows the
original value. SMART 2.0 and later require PKCE with `S256`. This rests on the SMART 2.0
change list.

### Scopes

Scopes have three parts: **context**, **resource type**, and **permissions**.

- Context `patient/` means data about the patient in context.
- Context `user/` means anything the logged-in user is allowed to see.
- Context `system/` means access for a backend service with no user (below).

SMART version 1 wrote permissions as `.read` or `.write`. SMART version 2 writes them as
letters, any combination of `c` (create), `r` (read), `u` (update), `d` (delete) and
`s` (search):

| Version 1 | Version 2 equivalent |
|---|---|
| `patient/Observation.read` | `patient/Observation.rs` |
| `user/*.read` | `user/*.rs` |
| `patient/MedicationRequest.write` | `patient/MedicationRequest.cud` |

Version 2 also allows **granular scopes** that add a search filter, for example:

```
patient/Observation.rs?category=http://terminology.hl7.org/CodeSystem/observation-category|laboratory
```

which allows reading only lab results.

Other scopes to know:

| Scope | Meaning |
|---|---|
| `launch` | This is an EHR launch; give me the launch context |
| `launch/patient` | Standalone launch; ask the user to choose a patient |
| `openid fhirUser` | Give me an `id_token` saying who the user is, including a link to their Practitioner or Patient record |
| `offline_access` | Give me a refresh token that works after the user closes the app |
| `online_access` | Give me a refresh token that works only while the user is logged in |

A good interview point, also in the repo's SMART standard: ask for the narrowest scopes
that work. Asking for `patient/*.read` is convenient in a test environment but a real EHR
may refuse it, and broad access is a privacy risk.

### Refresh tokens

Access tokens expire, often after about an hour; the exact time is up to the server. A
**refresh token** lets the app get a new access token without sending the user through
the login again. Refresh tokens are sensitive and must be stored securely.

### Backend Services: system-to-system access

Some software has no user present, such as a nightly data export. **SMART Backend
Services**, defined in the same guide, handles this:

1. The service creates a public/private key pair and registers the public key (or a URL
   of its public keys, called a **JWKS URL**) with the server ahead of time.
2. To get a token, it signs a short JWT with its private key and sends it to the token
   endpoint using the OAuth `client_credentials` grant, with
   `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer`.
3. The server checks the signature and returns an access token with `system/` scopes.

There is no browser, no user and no refresh token; the service requests a new token when
the old one expires. Bulk data export (module 6) normally uses this flow.

```mermaid
sequenceDiagram
    participant Svc as Backend service
    participant Auth as Authorization server
    participant FHIR as FHIR server
    Note over Svc,Auth: Ahead of time: register client_id and public key (JWKS)
    Svc->>Auth: GET [base]/.well-known/smart-configuration
    Auth-->>Svc: token_endpoint, supported signing algorithms
    Note over Svc: Sign a JWT with the private key<br/>iss = sub = client_id, aud = token_endpoint,<br/>exp within 5 minutes, unique jti
    Svc->>Auth: POST token_endpoint<br/>grant_type=client_credentials, scope=system/...,<br/>client_assertion_type=...jwt-bearer, client_assertion=JWT
    Note over Auth: Verify signature with the registered key,<br/>check aud, exp and jti not reused
    Auth-->>Svc: access_token, expires_in, granted system/ scopes
    Svc->>FHIR: Requests with Authorization: Bearer token
    Note over Svc: No refresh token. Sign a new JWT when the token expires.
```

[apps/bulk-export](../apps/bulk-export/src/client.ts) runs this flow before its export:
the client makes a key pair, signs the JWT and prints its header and claims, then sends
the token on every export request. Run it with the module 6 "Try it" steps.


### Other security topics interviewers raise

- **Transport security.** All FHIR traffic with real data must use HTTPS (TLS).
- **Auditing.** FHIR has an **AuditEvent** resource for recording who accessed what, and
  a **Provenance** resource for recording where data came from and who changed it.
- **Consent.** The **Consent** resource records a patient's choices about data sharing,
  although enforcing consent is mostly left to each system.
- **HIPAA.** The US privacy law governing health data. The "minimum necessary" idea in
  HIPAA is the legal reason for asking for narrow scopes.
- **UDAP.** A set of security practices using certificates for app registration and
  authentication, published by HL7 as an implementation guide. Search results indicate
  that TEFCA's FHIR exchange uses it (module 7). That claim rests on a search extract,
  not a source read in full.
- **Token storage in a browser.** The fhirclient library keeps state in
  `sessionStorage`. Copying tokens into `localStorage`, cookies or logs makes them easier
  to steal; the repo's standard forbids this.

## Read a real example

A token response, as the authorization server sends it in step 6. Values are made up.

```json
{
  "access_token": "eyJhbGciOi...",
  "token_type": "Bearer",
  "expires_in": 3600,
  "scope": "launch openid fhirUser patient/Patient.rs patient/Observation.rs",
  "id_token": "eyJhbGciOi...",
  "refresh_token": "a1b2c3...",
  "patient": "123",
  "encounter": "enc-456",
  "need_patient_banner": false
}
```

- `scope` is what was **granted**, which can be less than what was requested. Apps must
  check it rather than assume.
- `patient` and `encounter` are the launch context: the `id`s of the records the
  clinician had open.
- `need_patient_banner: false` tells the app the EHR already shows the patient's name, so
  the app need not repeat it.

## Try it

These need the SMART launcher, which runs in a browser. They were not tested from the
environment this course was written in.

1. Open https://launch.smarthealthit.org. Choose **Provider EHR Launch**, pick a patient,
   and set the **App Launch URL** to one of the sample apps the page offers.
2. Open your browser's developer tools (F12), go to the **Network** tab, then launch.
   Find these requests in order: `.well-known/smart-configuration`, `authorize`, `token`.
3. Click the `token` request and read its response. Find `access_token`, `scope` and
   `patient`.
4. If you can run this repo, follow the steps in the repo [README](../README.md) section
   "SMART app launch" and do its exercises, which include removing a scope and seeing
   what fails.
5. Watch the whole EHR launch against this repo's app. The specification is
   [SMART App Launch](https://hl7.org/fhir/smart-app-launch/), and the
   [SMART JS tutorial](https://docs.smarthealthit.org/tutorials/javascript/) builds a client
   for it. Here, [apps/smart-auth](../apps/smart-auth/src/server.ts) is the system's
   authorization server and the gateway in front of
   [apps/fhir-server](../apps/fhir-server/src/server.ts), which serves the synthetic patients.
   Start the system (see the [run-the-system skill](../.claude/skills/run-the-system/SKILL.md)),
   replay the patients, then run `pnpm --filter smart-auth demo`. The client prints each
   step of the diagram above: the launch redirect for a real patient, discovery, PKCE, the
   `state` check, the token response, checking the `id_token` signature against the
   server's keys, and FHIR calls for that patient. The simulated user denies
   `patient/MedicationRequest.rs`, so you see the granted scope come back smaller than
   requested and the server return `403`. Reading another patient's record returns `404`.
   It also shows a reused code rejected and a refresh token exchanged for a new access
   token.

   **Why the gateway adds `patient=` itself.** A `patient/` scope means "this patient's
   records only". If the gateway passed the app's search through as sent, a search with no
   `patient=` would return every patient's observations. So the gateway ignores what the app
   asked for and sets `patient=` to the patient in the token, and refuses a search that names
   anyone else. A single read is checked the same way: a record from outside the patient's
   compartment answers `404`, not `403`, so an app cannot probe which ids exist.
6. Sign in to the care dashboard. With the system running, open http://localhost:3006. The
   dashboard sends you to [apps/smart-auth](../apps/smart-auth/src/server.ts), which shows a
   page of demo clinicians; pick one and you are back on the dashboard with their name in the
   nav. In DevTools' **Network** tab find `auth/login`, `authorize`, `login` and
   `auth/callback`. You will not see the token response or the `id_token`: the dashboard
   exchanges the code on its own server, with its client secret, and checks the `id_token`'s
   signature, issuer, audience and `nonce` there
   ([apps/care-dashboard/src/lib/auth.ts](../apps/care-dashboard/src/lib/auth.ts)). Its
   cookie holds only the clinician's name and `fhirUser`.

   **Sign-in is not a launch.** The dashboard is a confidential client that wants to know
   *who* the user is, so it asks for `openid fhirUser` and nothing else, and smart-auth grants
   it no `patient/` scopes. It reads its own database, as a real EHR does. A launched app
   wants the opposite: access to *one patient's* data, with the user's identity as an extra.
   The `fhirUser` from sign-in is what the dashboard writes into its audit log when a
   clinician approves a task the care agent drafted.

## Check yourself

1. What does SMART App Launch add to OAuth 2.0?
2. Walk through the EHR launch in seven steps.
3. What is the difference between an EHR launch and a standalone launch?
4. What is a public client, and why can it not hold a secret?
5. What does PKCE prevent, and how?
6. Translate `patient/Observation.read` to SMART v2 and explain the letters.
7. What is the difference between `patient/`, `user/` and `system/` scopes?
8. How does a backend service get a token without a user?
9. Why should an app check the granted `scope` in the token response?
