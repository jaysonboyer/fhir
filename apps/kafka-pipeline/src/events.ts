// Pure logic: turning Synthea FHIR bundles into Kafka events, and the rules the consumers apply.
// No Kafka here, so it is all unit-testable.

export type Resource = { resourceType: string; id: string; [key: string]: unknown };
export type Bundle = { resourceType: "Bundle"; entry?: { resource: Resource }[] };
export type FhirEvent = { topic: string; key: string; time: string; resource: Resource };

// biome-ignore lint/suspicious/noExplicitAny: FHIR JSON is read by optional-chained paths; typing every resource is out of scope
export type R = Record<string, any>;

// When each resource "happened" in the simulated world. Resource types not listed are not streamed.
const timeOf: Record<string, (r: R) => string | undefined> = {
  Patient: (r) => r.birthDate,
  Encounter: (r) => r.period?.start,
  Condition: (r) => r.onsetDateTime ?? r.recordedDate,
  Observation: (r) => r.effectiveDateTime ?? r.issued,
  MedicationRequest: (r) => r.authoredOn,
  Procedure: (r) => r.performedPeriod?.start ?? r.performedDateTime,
  Immunization: (r) => r.occurrenceDateTime,
  Claim: (r) => r.billablePeriod?.start ?? r.created,
};

export const TOPICS = Object.keys(timeOf).map((type) => `fhir.${type}`);
export const DLQ = "fhir.dlq";

// Synthea references the patient as "urn:uuid:<id>" inside a bundle; the bare id is the Kafka key.
export function patientId(r: R): string | undefined {
  if (r.resourceType === "Patient") return r.id;
  const ref: string | undefined = r.subject?.reference ?? r.patient?.reference;
  return ref?.replace(/^urn:uuid:|^Patient\//, "");
}

export function bundleToEvents(bundle: Bundle): FhirEvent[] {
  const events: FhirEvent[] = [];
  for (const { resource } of bundle.entry ?? []) {
    const time = timeOf[resource.resourceType]?.(resource);
    const key = patientId(resource);
    if (time && key) events.push({ topic: `fhir.${resource.resourceType}`, key, time, resource });
  }
  return events;
}

// Merges every patient's events into one timeline, the order a live feed would deliver them in.
export const byTime = (a: FhirEvent, b: FhirEvent) => Date.parse(a.time) - Date.parse(b.time);

// ADT-style alert: an emergency or inpatient encounter is what a practice wants to hear about the same day.
const ALERT_CLASSES: Record<string, string> = { EMER: "ED visit", IMP: "Inpatient admission" };
export function encounterAlert(encounter: R): string | undefined {
  const kind = ALERT_CLASSES[encounter.class?.code];
  if (!kind) return undefined;
  return `${kind}: ${encounter.type?.[0]?.text ?? "unknown reason"}`;
}

// Care gap: HbA1c above 7%, the ADA target for most adults with diabetes. (Quality measures use 8% and 9%;
// Synthea's patients rarely go that high.) Fire on the crossing, not on every high reading.
export const A1C_LOINC = "4548-4";
export const A1C_LIMIT = 7;
export function a1cValue(observation: R): number | undefined {
  const isA1c = observation.code?.coding?.some((c: R) => c.system === "http://loinc.org" && c.code === A1C_LOINC);
  return isA1c ? observation.valueQuantity?.value : undefined;
}
export function a1cTransition(previous: number | undefined, current: number): "opened" | "closed" | undefined {
  const wasHigh = previous !== undefined && previous > A1C_LIMIT;
  const isHigh = current > A1C_LIMIT;
  if (isHigh && !wasHigh) return "opened";
  if (!isHigh && wasHigh) return "closed";
  return undefined;
}
