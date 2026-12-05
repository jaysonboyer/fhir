import type { LiveEvent } from "@/lib/fhir";
import { liveEvents } from "@/lib/live";

// Server-Sent Events: a long-lived HTTP response the server keeps writing "data: ..." lines to.
// One-way (server to browser) is all a feed needs, and EventSource reconnects by itself.

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  let emitter: Awaited<ReturnType<typeof liveEvents>>;
  try {
    emitter = await liveEvents();
  } catch (error) {
    return new Response(`Kafka unavailable: ${error}`, { status: 503 });
  }
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      const send = (event: LiveEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      // A comment line at once, so the browser gets headers now (EventSource "open") instead of at the first
      // event; then one every 20 seconds, so idle proxies do not drop the connection.
      controller.enqueue(encoder.encode(": connected\n\n"));
      const heartbeat = setInterval(() => controller.enqueue(encoder.encode(": heartbeat\n\n")), 20_000);
      emitter.on("event", send);
      request.signal.addEventListener("abort", () => {
        clearInterval(heartbeat);
        emitter.off("event", send);
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
