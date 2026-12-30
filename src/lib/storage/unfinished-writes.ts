import { env } from "@/lib/env";
import { createBackupStorageProvider, createPlainStorage } from "./factory";

/** No write takes this long without touching its file. */
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;

/** Remove what writes interrupted by a crash left in the recording and backup storage. */
export async function sweepUnfinishedWrites(now = new Date()): Promise<number> {
    const olderThan = new Date(now.getTime() - ABANDONED_AFTER_MS);
    const storages = [
        createPlainStorage(),
        ...(env.BACKUP_STORAGE_PATH ? [createBackupStorageProvider()] : []),
    ];
    let removed = 0;
    for (const storage of storages)
        removed += (await storage.sweepUnfinishedWrites?.(olderThan)) ?? 0;
    return removed;
}

let started = false;

/** Sweep once after boot. Safe to call more than once per process. */
export function startUnfinishedWriteSweep(): void {
    if (started) return;
    started = true;
    void sweepUnfinishedWrites()
        .then((removed) => {
            if (removed > 0)
                console.log(
                    `[storage] removed ${removed} unfinished file(s) left by interrupted writes`,
                );
        })
        .catch((error) => {
            console.error("[storage] unfinished files were not swept:", error);
        });
}
