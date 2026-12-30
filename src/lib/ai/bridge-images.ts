import { providerFetch } from "./provider-fetch";
import { announcesImages } from "./provider-presets";

const HEALTH_TIMEOUT_MS = 5_000;

/**
 * Whether images sent to this provider reach its model. An agent bridge built
 * before it passed images on answers as if a request had none, so a preset
 * behind the bridge gets them only when the bridge's `/health` says so.
 */
export async function imagesReachModel(provider: {
    provider: string;
    baseUrl: string | null;
}): Promise<boolean> {
    if (!announcesImages(provider.provider)) return true;
    const taken = await bridgeTakesImages(provider.baseUrl);
    if (taken) return true;
    console.warn(
        taken === null
            ? "[ai] the agent bridge did not answer /health next to its /v1, so it gets no images"
            : "[ai] the agent bridge was built before it took images, so it gets none; rebuild it from this release",
    );
    return false;
}

/** Null when the bridge could not be asked. */
async function bridgeTakesImages(
    baseUrl: string | null,
): Promise<boolean | null> {
    if (!baseUrl) return null;
    try {
        const base = baseUrl.replace(/\/*$/, "/");
        const response = await providerFetch(new URL("../health", base), {
            signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
        });
        if (!response.ok) return null;
        const health: unknown = await response.json();
        return (
            typeof health === "object" &&
            health !== null &&
            "images" in health &&
            health.images === true
        );
    } catch {
        return null;
    }
}
