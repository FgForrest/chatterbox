export const SYNC_CONFIG = {
    defaultInterval: parseInt(
        process.env.NEXT_PUBLIC_SYNC_INTERVAL || "300000",
        10,
    ),
    minInterval: parseInt(
        process.env.NEXT_PUBLIC_MIN_SYNC_INTERVAL || "60000",
        10,
    ),
} as const;
