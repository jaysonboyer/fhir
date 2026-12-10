# Handoff: what an EHR integration role asks for, and what this demo should show

Written 2026-12-09. The target is a Senior Software Engineer, EHR Integration posting: SMART on FHIR, CDS
Hooks, and Epic onboarding. This repo is a **demo and learning app**. It is not resume evidence and it does
not change the resume or its match score. Its job is to make the hands-on parts of the role something Jay
can show and talk through in an interview: open the app, walk the flow, explain the tradeoffs.

So the bar for each piece is "can I demo this and answer follow-up questions about it". A test for whether a
piece is good enough: could Jay share the screen, run it, and explain what each request does?

## What the role asks for, and what to build here

| The role asks for | What this repo has | What to add so it demos well |
|---|---|---|
| **CDS Hooks services with prefetch that respond within EHR time limits** | `cds-services`: patient-view, order-select and order-sign with a prefetch template, at tutorial level | Spec step 5: the dashboard calls it, over real data. Then **measure latency** (p50/p95 under load, against a stated budget such as 500 ms). Add a fallback for when prefetch is absent, a timeout with a fail-open path, and tests for each. Put the numbers in the README |
| **Server side: FHIR R4 APIs, mapping to an internal data model, profiles and extensions** | `fhir-server`: read, search with paging, conditional create and update over Postgres. `validation`: US Core | Spec step 6: a FHIR Shorthand profile with **an extension**, built with SUSHI and enforced at the server or the pipeline. A `CapabilityStatement` that declares the profiles, and `$validate`. A doc of the internal model ↔ FHIR mapping |
| **SMART on FHIR apps: EHR and standalone launch, OAuth 2.0 with PKCE, backend services** | `smart-app`: EHR launch. `cerner-smart-app`: EHR and standalone patient launch against Oracle Health. `smart-auth`: PKCE on the server side. `bulk-export`: a backend-services client | Spec steps 4 and 10. Then **one app registered on Epic's sandbox** (fhir.epic.com, non-production client ID), built on `cerner-smart-app`'s model. It should do EHR launch, standalone launch with PKCE, and a backend-services client using a `private_key_jwt` JWKS |
| **HL7 v2 and interface engine flows** | `v2-to-fhir`: ADT and ORU parsing | Spec step 7, plus **Mirth Connect** in Docker: one channel that takes ORU^R01 over MLLP and posts FHIR to `fhir-server`. Commit the channel export |
| **Lab orders and results: ServiceRequest, DiagnosticReport, Observation, HL7 v2 ORM/ORU** | Docs only (`docs/lab-order-result-relationships.md`) | The whole loop: `order-sign` → ServiceRequest → **ORM^O01 out** → ORU^R01 back through Mirth → a DiagnosticReport. Its `result` points at the Observations and its `basedOn` points at the ServiceRequest |
| **Interface engines such as Mirth, Rhapsody or Cloverleaf** | Nothing | The Mirth channels above |
| **FHIR Subscriptions and Bulk FHIR** | `subscriptions`, and `bulk-export` (`$export`, backend services) | Spec steps 8 and 9, fed from real data |
| **An Epic Showroom listing, or an app built in the Oracle Health code console** | `cerner-smart-app`, registered in the Oracle Health code console | Nothing new. **Keep `cerner-smart-app`**: the spec and the ehr-launch plan now keep it (2026-12-09). It is the only app here that runs against a real EHR vendor's sandbox. Record its code-console registration in its README |
| **USCDI, Da Vinci implementation guides, or ONC certification work** | US Core validation fixtures; Da Vinci in the docs | Spec step 11: prior auth on `order-sign`, shaped like **Da Vinci CRD**. Validate against US Core profiles in CI |

## What a demo cannot stand in for

Some of the posting is about having done the job: taking an app through Epic onboarding and go-live, three
years of EHR integrations in production, working with clinicians and health-system IT, and CDS Hooks in
production. In an interview, say plainly that this repo is a demo, built to learn the standards hands-on.
Don't present it as production work.

## For each piece, leave behind

- A README section: what it does, how to run it, and one number (latency, message count, profile count or
  test count).
- Tests in `pnpm test`.
- The honest limit, for example "sandbox client, not production" or "synthetic Synthea data".
- A short walkthrough of the flow for the interview demo (the requests, in order, and what each one proves).

## Order of work

1. **Spec step 5 plus the latency work.** This is the CDS Hooks gap the Natera interviewer asked about.
2. **Spec step 6:** profiles and extensions with SUSHI.
3. **Spec steps 4 and 10, then the Epic sandbox app.** Step 4 now keeps `cerner-smart-app`, and the plan's
   Task 3 records its code-console registration. The Epic app follows its model: one app per vendor sandbox,
   next to `smart-app` running against `smart-auth`.
4. **Mirth, the lab order loop, and spec step 7.**
5. **Spec steps 8, 9 and 11.**
