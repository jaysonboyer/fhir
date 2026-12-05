import type { Metadata } from "next";
import { AlertInbox } from "@/components/AlertInbox";
import { CareTasks } from "@/components/CareTasks";
import { getProposedTasks, getUnacknowledgedAlerts } from "@/lib/queries";

export const metadata: Metadata = { title: "Alerts · Care dashboard" };

export default async function AlertsPage() {
  const [{ alerts, total, acknowledged }, tasks] = await Promise.all([getUnacknowledgedAlerts(), getProposedTasks()]);
  return (
    <>
      <h1>Alerts</h1>
      <p className="muted">
        ED visits and inpatient admissions, newest first. {acknowledged} acknowledged so far. The list refreshes itself
        as new alerts arrive in the live feed.
      </p>
      <CareTasks tasks={tasks} />
      <AlertInbox alerts={alerts} total={total} />
    </>
  );
}
