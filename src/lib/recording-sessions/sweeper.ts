import {
    listRecordingSessionSweepCandidates,
    sweepTerminalRecordingSession,
} from "@/db/queries/recording-session-sweep";
import { captureServerException } from "@/lib/posthog-server";
import { reconcileRecordingSession } from "./finalize-publication";
import { expireRecordingCaptureKeys } from "./store";

const TICK_MS = 60 * 60 * 1000;
const MAX_SESSIONS_PER_TICK = 50;

let started = false;
let running = false;

/** Sweep one bounded batch of recorder sessions and retire expired capture keys. */
export async function sweepRecordingSessions(
    now = new Date(),
): Promise<number> {
    const candidates = await listRecordingSessionSweepCandidates(
        now,
        MAX_SESSIONS_PER_TICK,
    );
    let count = 0;
    for (const { id, user_id, status } of candidates) {
        try {
            const swept =
                status === "completing"
                    ? await reconcileRecordingSession(user_id, id, now)
                    : await sweepTerminalRecordingSession(
                          { id, userId: user_id },
                          now,
                      );
            if (swept) count++;
        } catch (error) {
            captureServerException(error, {
                source: "recording-session-sweep-candidate",
            });
        }
    }
    await expireRecordingCaptureKeys(MAX_SESSIONS_PER_TICK);
    return count;
}

async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
        await sweepRecordingSessions();
    } catch (error) {
        captureServerException(error, { source: "recording-sessions-sweeper" });
    } finally {
        running = false;
    }
}

/** Start the abandoned-session sweep. Safe to call more than once. */
export function startRecordingSessionSweeper(): void {
    if (started) return;
    started = true;
    const interval = setInterval(() => {
        void tick();
    }, TICK_MS);
    interval.unref?.();
    void tick();
}

/** Test seam. */
export function __resetRecordingSessionSweeperForTests(): void {
    started = false;
    running = false;
}
