import { encounterAlert } from "./events.ts";
import { consume, where } from "./kafka.ts";

// Consumer group "adt-alerts": tells a practice its patient just went to the ED or was admitted.
// Stateless, so any member of the group can handle any partition. Start two to watch the rebalance.

await consume("adt-alerts", ["fhir.Encounter"], (encounter, p) => {
  const alert = encounterAlert(encounter);
  if (alert)
    console.log(
      `ALERT  ${encounter.period?.start?.slice(0, 10)}  patient ${p.message.key?.toString().slice(0, 8)}  ${alert}  (${where(p)})`,
    );
});
