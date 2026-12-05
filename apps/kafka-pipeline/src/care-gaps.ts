import { a1cTransition, a1cValue } from "./events.ts";
import { consume, where } from "./kafka.ts";

// Consumer group "care-gaps": opens a care gap when a patient's HbA1c crosses 7%, closes it when it drops back.
// Stateful: it remembers each patient's last value. That works only because the producer keys by patient,
// so all of one patient's results land on one partition, in order, at one consumer.
// shortcut: state is in memory and lost on restart; a real service would keep it in a state store or a table.

const lastA1c = new Map<string, number>();

await consume("care-gaps", ["fhir.Observation"], (observation, p) => {
  const value = a1cValue(observation);
  const patient = p.message.key?.toString() ?? "";
  if (value === undefined) return;
  const change = a1cTransition(lastA1c.get(patient), value);
  lastA1c.set(patient, value);
  if (change) {
    console.log(
      `GAP ${change.toUpperCase().padEnd(6)}  ${observation.effectiveDateTime?.slice(0, 10)}  patient ${patient.slice(0, 8)}  HbA1c ${value}%  (${where(p)})`,
    );
  }
});
