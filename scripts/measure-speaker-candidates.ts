import { pathToFileURL } from "node:url";
import { runSpeakerMeasurement } from "@/lib/learn/speaker-measurement-cli";
import { SpeakerMeasurementInputError } from "@/lib/learn/speaker-measurement-errors";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runSpeakerMeasurement(process.argv.slice(2)).catch((error: unknown) => {
        console.error(
            error instanceof SpeakerMeasurementInputError
                ? error.message
                : "Speaker measurement failed. See --help.",
        );
        process.exitCode = 1;
    });
}
