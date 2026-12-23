import { env } from "@/lib/env";
import { apiHandler } from "@/lib/errors";

/** Preserve HSTS on recorder routes that bypass proxy body buffering. */
export function recorderStreamingHandler<Context>(
    handler: Parameters<typeof apiHandler<Context>>[0],
) {
    const handle = apiHandler<Context>(handler);
    return async (request: Request, context?: Context) => {
        const response = await handle(request, context);
        if (env.APP_URL?.startsWith("https://")) {
            response.headers.set(
                "Strict-Transport-Security",
                "max-age=31536000",
            );
        }
        return response;
    };
}
