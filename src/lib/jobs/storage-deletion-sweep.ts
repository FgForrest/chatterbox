import { reapExpiredScreenshotUploads } from "@/db/queries/recording-screenshots";
import {
    claimStorageDeletions,
    settleStorageDeletion,
} from "@/db/queries/storage-deletions";
import { awaitStorageOperation } from "@/lib/storage/abortable";
import { StorageObjectMissingError } from "@/lib/storage/errors";
import { createStorageProvider } from "@/lib/storage/factory";

const SWEEP_BUDGET_MS = 10_000;
const DELETE_TIMEOUT_MS = 2_000;
const BATCH_SIZE = 4;
const MAX_PER_PASS = 24;
const MAX_PER_OWNER = 4;

class OwnerRounds {
    private readonly round = new Set<string>();
    private readonly counts = new Map<string, number>();
    private readonly capped = new Set<string>();

    get excluded() {
        return [...new Set([...this.round, ...this.capped])];
    }

    get mayHaveMore() {
        return this.capped.size > 0;
    }

    record(owner: string) {
        this.round.add(owner);
        const count = (this.counts.get(owner) ?? 0) + 1;
        this.counts.set(owner, count);
        if (count >= MAX_PER_OWNER) this.capped.add(owner);
    }

    nextRound() {
        if (!this.round.size) return false;
        this.round.clear();
        return true;
    }
}

async function deleteClaimedObject(
    row: Parameters<typeof settleStorageDeletion>[0],
    deadline: number,
) {
    const startedAt = new Date();
    const signal = AbortSignal.timeout(
        Math.max(
            0,
            Math.min(DELETE_TIMEOUT_MS, deadline - startedAt.getTime()),
        ),
    );
    let confirmed = false;
    try {
        await awaitStorageOperation(signal, () =>
            createStorageProvider().deleteFile(row.storageKey, signal),
        );
        confirmed = true;
    } catch (error) {
        confirmed = error instanceof StorageObjectMissingError;
    }
    return settleStorageDeletion(row, confirmed, new Date(), startedAt);
}

/**
 * Reclaim expired screenshot writes and delete their objects independently of accounts.
 * A screenshot put gets one 30-second request. The sweep confirms deletion
 * starting at least one hour past its dispatch deadline before retiring an
 * uncertain guard, even when an earlier delete reported the object missing.
 */
export async function runStorageDeletionSweep(): Promise<{
    deleted: number;
    more: boolean;
}> {
    const deadline = Date.now() + SWEEP_BUDGET_MS;
    const uploadRounds = new OwnerRounds();
    let reaped = 0;
    while (reaped < MAX_PER_PASS && Date.now() < deadline) {
        const owners = await reapExpiredScreenshotUploads(
            new Date(),
            Math.min(BATCH_SIZE, MAX_PER_PASS - reaped),
            uploadRounds.excluded,
        );
        if (!owners.length) {
            if (uploadRounds.nextRound()) continue;
            break;
        }
        reaped += owners.length;
        for (const owner of owners) uploadRounds.record(owner);
    }

    const deletionRounds = new OwnerRounds();
    let claimed = 0;
    let deleted = 0;
    while (claimed < MAX_PER_PASS && Date.now() < deadline) {
        const rows = await claimStorageDeletions(
            new Date(),
            Math.min(BATCH_SIZE, MAX_PER_PASS - claimed),
            deletionRounds.excluded,
        );
        if (!rows.length) {
            if (deletionRounds.nextRound()) continue;
            break;
        }
        claimed += rows.length;
        for (const { ownerId } of rows) deletionRounds.record(ownerId);
        const results = await Promise.allSettled(
            rows.map((row) => deleteClaimedObject(row, deadline)),
        );
        for (const result of results) {
            if (result.status === "rejected") throw result.reason;
            if (result.value) deleted++;
        }
    }
    return {
        deleted,
        more:
            Date.now() >= deadline ||
            reaped >= MAX_PER_PASS ||
            claimed >= MAX_PER_PASS ||
            uploadRounds.mayHaveMore ||
            deletionRounds.mayHaveMore,
    };
}
