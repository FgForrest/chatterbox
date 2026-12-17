import { requireApiSession } from "@/lib/auth-server";
import { apiHandler } from "@/lib/errors";
import { buildFingerprint } from "@/lib/events/build-fingerprint";
import {
    personalEventChannel,
    subscribePersonalEvents,
} from "@/lib/events/personal";
import { mayReceiveOrganizationEvent } from "@/lib/events/visibility";
import { getOrgUserId } from "@/lib/org/config";
import {
    type OrgEvent,
    orgEventChannel,
    subscribeOrgEvents,
} from "@/lib/org/events";

export const dynamic = "force-dynamic";

const KEEPALIVE_MS = 25_000;

/**
 * Stream the viewer's personal and configured Organization invalidations. `hello` opens it once
 * nothing can be missed any more, and names the build. `resync` says that events were lost.
 */
export const GET = apiHandler(async (request: Request) => {
    const session = await requireApiSession(request);
    const hasOrg = Boolean(await getOrgUserId());

    const encoder = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream({
        start(controller) {
            let closed = false;
            const write = (chunk: string) => {
                if (closed) return;
                try {
                    controller.enqueue(encoder.encode(chunk));
                } catch {
                    closed = true;
                    cleanup();
                }
            };
            const unsubscribeOrg = hasOrg
                ? subscribeOrgEvents((event: OrgEvent) => {
                      void mayReceiveOrganizationEvent(session.user.id, event)
                          .then((allowed) => {
                              if (allowed)
                                  write(
                                      `data: ${JSON.stringify(event.type === "tree" ? { type: "tree" } : event)}\n\n`,
                                  );
                          })
                          .catch(() => {});
                  })
                : () => {};
            const unsubscribePersonal = subscribePersonalEvents(
                session.user.id,
                (event) => {
                    const frame =
                        event.type === "screenshots"
                            ? {
                                  type: event.type,
                                  recordingId: event.recordingId,
                              }
                            : { type: event.type };
                    write(`data: ${JSON.stringify(frame)}\n\n`);
                },
            );
            const channels = hasOrg
                ? [personalEventChannel, orgEventChannel]
                : [personalEventChannel];
            const stopRestored = channels.map((channel) =>
                channel.onRestored(() =>
                    write(`data: ${JSON.stringify({ type: "resync" })}\n\n`),
                ),
            );
            const keepalive = setInterval(
                () => write(": keep-alive\n\n"),
                KEEPALIVE_MS,
            );
            cleanup = () => {
                closed = true;
                clearInterval(keepalive);
                unsubscribeOrg();
                unsubscribePersonal();
                for (const stop of stopRestored) stop();
                request.signal.removeEventListener("abort", cleanup);
                try {
                    controller.close();
                } catch {
                    // Already closed by the client.
                }
            };
            request.signal.addEventListener("abort", cleanup, { once: true });
            if (request.signal.aborted) cleanup();
            write(": connected\n\n");
            void Promise.all(channels.map((channel) => channel.ready())).then(
                () => {
                    const build = buildFingerprint();
                    const hello = { type: "hello", ...(build && { build }) };
                    write(`data: ${JSON.stringify(hello)}\n\n`);
                },
            );
        },
        cancel() {
            cleanup();
        },
    });

    return new Response(stream, {
        headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
        },
    });
});
