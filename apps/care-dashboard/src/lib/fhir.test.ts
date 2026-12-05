import assert from "node:assert/strict";
import { test } from "node:test";
import { age, cleanName, patientName, summarize } from "./fhir.ts";

test("names lose Synthea's digits", () => {
  assert.equal(cleanName("Lorna458 Homenick806"), "Lorna Homenick");
  assert.equal(patientName({ name: [{ given: ["Jona712"], family: "Bosco882" }] }), "Jona Bosco");
  assert.equal(patientName({}), "Unknown");
});

test("age counts birthdays, not just years", () => {
  assert.equal(age("1980-06-15", new Date("2026-06-14")), 45);
  assert.equal(age("1980-06-15", new Date("2026-06-15")), 46);
});

test("summarize flags ED and inpatient encounters as alerts", () => {
  const ed = summarize(
    "fhir.Encounter",
    { class: { code: "EMER" }, type: [{ text: "Emergency room admission" }], period: { start: "2026-01-02" } },
    "p1",
  );
  assert.deepEqual(ed, {
    topic: "Encounter",
    patientId: "p1",
    alert: true,
    time: "2026-01-02",
    summary: "ED visit: Emergency room admission",
  });
  const lab = summarize(
    "fhir.Observation",
    { code: { text: "Hemoglobin A1c" }, valueQuantity: { value: 7.123, unit: "%" }, effectiveDateTime: "2026-01-03" },
    "p1",
  );
  assert.equal(lab?.summary, "Hemoglobin A1c: 7.12 %");
  assert.equal(lab?.alert, false);
  assert.equal(summarize("fhir.Provenance", {}, "p1"), undefined);
  assert.equal(
    summarize("fhir.MedicationRequest", { medicationReference: { reference: "urn:uuid:m1" } }, "p1")?.summary,
    "Prescribed: a medication",
  );
});
