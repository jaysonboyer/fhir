import assert from "node:assert/strict";
import { test } from "node:test";
import { a1cTransition, a1cValue, type Bundle, bundleToEvents, byTime, encounterAlert } from "./events.ts";

// A Synthea-shaped bundle: patient first, references as urn:uuid, one resource type that is not streamed.
const bundle: Bundle = {
  resourceType: "Bundle",
  entry: [
    { resource: { resourceType: "Patient", id: "p1", birthDate: "1970-01-01" } },
    {
      resource: {
        resourceType: "Encounter",
        id: "e1",
        subject: { reference: "urn:uuid:p1" },
        class: { code: "EMER" },
        type: [{ text: "Emergency room admission" }],
        period: { start: "2025-03-01T10:00:00-05:00" },
      },
    },
    {
      resource: {
        resourceType: "Observation",
        id: "o1",
        subject: { reference: "urn:uuid:p1" },
        code: { coding: [{ system: "http://loinc.org", code: "4548-4" }] },
        valueQuantity: { value: 9.4 },
        effectiveDateTime: "2025-02-01T09:00:00-05:00",
      },
    },
    { resource: { resourceType: "Provenance", id: "x1", target: [] } },
  ],
};

test("bundleToEvents routes by type, keys by patient and skips unstreamed types", () => {
  const events = bundleToEvents(bundle);
  assert.deepEqual(
    events.map((e) => [e.topic, e.key]),
    [
      ["fhir.Patient", "p1"],
      ["fhir.Encounter", "p1"],
      ["fhir.Observation", "p1"],
    ],
  );
  assert.deepEqual(
    events.sort(byTime).map((e) => e.resource.id),
    ["p1", "o1", "e1"],
  );
});

test("encounterAlert fires for ED and inpatient only", () => {
  assert.equal(encounterAlert(bundle.entry?.[1].resource ?? {}), "ED visit: Emergency room admission");
  assert.equal(encounterAlert({ class: { code: "AMB" } }), undefined);
});

test("a1c care gap opens on the crossing and closes when it drops back", () => {
  assert.equal(a1cValue(bundle.entry?.[2].resource ?? {}), 9.4);
  assert.equal(a1cValue({ code: { coding: [{ system: "http://loinc.org", code: "8867-4" }] } }), undefined);
  assert.equal(a1cTransition(undefined, 9.4), "opened");
  assert.equal(a1cTransition(9.4, 10.1), undefined);
  assert.equal(a1cTransition(10.1, 6.8), "closed");
  assert.equal(a1cTransition(6.8, 6.5), undefined);
});
