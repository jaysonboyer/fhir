"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { LiveEvent } from "@/lib/fhir";

const KEEP = 40;

// The live feed: every event the kafka-pipeline producer sends, as it arrives, over Server-Sent Events.
// The producer's backfill can send thousands of events a second, so arrivals are buffered and drawn twice a
// second instead of re-rendering per event. Alerts are also announced to the rest of the page (AlertInbox).
export function Ticker() {
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [received, setReceived] = useState(0);
  const [status, setStatus] = useState<"connecting" | "live" | "offline">("connecting");
  const buffer = useRef<LiveEvent[]>([]);

  useEffect(() => {
    const source = new EventSource("/api/events");
    source.onopen = () => setStatus("live");
    source.onerror = () => setStatus("offline"); // EventSource retries by itself
    source.onmessage = (message) => {
      const event: LiveEvent = JSON.parse(message.data);
      buffer.current.push(event);
      if (event.alert) window.dispatchEvent(new CustomEvent("care-alert", { detail: event }));
    };
    const flush = setInterval(() => {
      const arrived = buffer.current;
      if (!arrived.length) return;
      buffer.current = [];
      setReceived((n) => n + arrived.length);
      setEvents((current) => [...arrived.reverse(), ...current].slice(0, KEEP));
    }, 500);
    return () => {
      source.close();
      clearInterval(flush);
    };
  }, []);

  return (
    <aside className="ticker" aria-label="Live event feed">
      <header>
        <h2>Live feed</h2>
        <span className={`status ${status}`}>{status}</span>
      </header>
      <p className="muted small">
        {received.toLocaleString()} events received. Run <code>pnpm produce</code> in kafka-pipeline to see more.
      </p>
      <ol>
        {events.map((e, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: events have no id, and the list only grows at the top
          <li key={`${received}-${i}`} className={e.alert ? "alert" : undefined}>
            <span className="date">{e.time.slice(0, 10)}</span>
            <span className={`badge ${e.topic}`}>{e.topic}</span>
            <Link href={`/patients/${e.patientId}`}>{e.summary}</Link>
          </li>
        ))}
      </ol>
    </aside>
  );
}
