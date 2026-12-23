import { db } from "@/db";
import {
    type RequestAdvanceInput,
    type RequestAdvanceResult,
    requestAdvanceInTx,
} from "@/lib/pipeline/trigger";

/** Request a pipeline advance in a transaction of its own. */
export function requestAdvance(
    input: RequestAdvanceInput,
): Promise<RequestAdvanceResult | null> {
    return db.transaction((tx) => requestAdvanceInTx(tx, input));
}
