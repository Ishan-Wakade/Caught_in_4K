import { subscribeDashboardEvents } from "@/lib/dashboard/events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const KEEPALIVE_MS = 15_000;

export function GET(request: Request) {
  const encoder = new TextEncoder();
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (request.signal.aborted) {
        controller.close();
        return;
      }

      const send = (message: string) => controller.enqueue(encoder.encode(message));
      const close = () => {
        cleanup();
        controller.close();
      };
      const unsubscribe = subscribeDashboardEvents(({ type, payload }) => {
        if (!/^[a-zA-Z0-9_-]+$/.test(type)) return;
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          close();
          return;
        }
        // Keep string payloads, line breaks, and punctuation inside one data line.
        send(`event: ${type}\ndata: ${JSON.stringify(payload ?? null)}\n\n`);
      });
      const keepalive = setInterval(() => {
        if ((controller.desiredSize ?? 0) > 0) send(": keepalive\n\n");
      }, KEEPALIVE_MS);
      cleanup = () => {
        clearInterval(keepalive);
        unsubscribe();
        request.signal.removeEventListener("abort", close);
      };
      request.signal.addEventListener("abort", close, { once: true });
      send(": connected\n\n");
    },
    cancel() {
      cleanup();
    },
  }, { highWaterMark: 32 });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
