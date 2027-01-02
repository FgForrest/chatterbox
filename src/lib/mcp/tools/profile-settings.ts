import { z } from "zod";
import { AI_OUTPUT_LANGUAGES } from "@/lib/ai/summary-presets";
import type { ActorContext } from "@/lib/authz/model";
import { locales } from "@/lib/i18n/config";
import { McpToolError } from "@/lib/mcp/errors";
import { validateProfileProviderPins } from "@/lib/profiles/providers";
import {
    audioProfileSettingsSchema,
    mailProfileSettingsSchema,
    type ProfileChannel,
    type ProfileScope,
    type ProfileSettings,
    type ProviderPin,
    parseProfileSettings,
} from "@/lib/profiles/settings";
import { TRANSCRIPTION_LANGUAGE_CODES } from "@/lib/recordings/language";

const audio = audioProfileSettingsSchema.shape.steps.shape;
const mail = mailProfileSettingsSchema.shape.steps.shape;
const promptText = z
    .string()
    .max(16_000)
    .nullable()
    .transform((value) => (value?.trim() ? value : null))
    .describe("Null or blank text restores the built-in text.");
const localizedTextChange = promptText.optional();
const localizedChange = z
    .strictObject(
        Object.fromEntries(
            locales.map((locale) => [locale, localizedTextChange]),
        ) as Record<(typeof locales)[number], typeof localizedTextChange>,
    )
    .describe(
        "Change only the specified languages. Null or blank text restores that language's built-in text.",
    );

export const profileId = z
    .string()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9_-]+$/);
export const profileScope = z.enum(["personal", "organization"]);

const providerChange = profileId
    .nullable()
    .describe(
        "A provider id from list_ai_providers. Null clears the pin and follows the app's provider selection rules.",
    );

function providerPatch<S extends z.ZodRawShape>(schema: z.ZodObject<S>) {
    return schema.extend({ provider: providerChange }).partial();
}

function promptPatch<S extends z.ZodRawShape>(schema: z.ZodObject<S>) {
    return schema
        .extend({
            provider: providerChange,
            prompt: localizedChange,
            fullPrompt: promptText,
        })
        .partial();
}

function summaryPatch<P extends z.ZodType>(preset: P) {
    return audio.summary
        .extend({
            preset,
            provider: providerChange,
            focus: promptText,
            outputFormat: localizedChange,
            fullPrompt: promptText,
            outputLanguage: z.enum(AI_OUTPUT_LANGUAGES.map(({ code }) => code)),
            multiPass: audio.summary.shape.multiPass
                .extend({
                    mergePrompt: promptText,
                })
                .partial(),
        })
        .partial();
}

const audioChanges = z
    .strictObject({
        trim: providerPatch(audio.trim.unwrap()),
        transcribe: audio.transcribe
            .extend({
                provider: providerChange,
                language: z
                    .enum(["auto", ...TRANSCRIPTION_LANGUAGE_CODES])
                    .nullable()
                    .transform((value) => (value === "auto" ? null : value))
                    .describe("Use null or auto for automatic detection."),
            })
            .partial(),
        learn: providerPatch(audio.learn),
        title: promptPatch(audio.title),
        tasks: audio.tasks.partial(),
        summary: summaryPatch(audio.summary.shape.preset),
        topics: promptPatch(audio.topics),
        agenda: promptPatch(audio.agenda),
    })
    .partial();

const mailChanges = audioChanges
    .pick({
        learn: true,
        title: true,
        tasks: true,
        summary: true,
    })
    .extend({ summary: summaryPatch(mail.summary.shape.preset).optional() });

const allChanges = audioChanges.extend({ summary: mailChanges.shape.summary });

export const profileChanges = allChanges.describe(
    "Partial settings keyed by step. Only supplied fields change, including individual languages and multi-pass fields. Mail supports learn, title, summary and tasks.",
);

const pinOutput = z.object({
    id: z.string(),
    name: z.string().nullable(),
    model: z.string().nullable(),
    scope: profileScope,
    state: z.enum(["ok", "disabled", "missing"]),
});

function providerOutput<S extends z.ZodRawShape>(schema: z.ZodObject<S>) {
    return schema.extend({ provider: pinOutput.nullable() });
}

export const profileSettingsOutput = z.union([
    audioProfileSettingsSchema.extend({
        steps: z.object({
            trim: providerOutput(audio.trim.unwrap()),
            transcribe: providerOutput(audio.transcribe),
            learn: providerOutput(audio.learn),
            title: providerOutput(audio.title),
            tasks: audio.tasks,
            summary: providerOutput(audio.summary),
            topics: providerOutput(audio.topics),
            agenda: providerOutput(audio.agenda),
        }),
    }),
    mailProfileSettingsSchema.extend({
        steps: z.object({
            learn: providerOutput(mail.learn),
            title: providerOutput(mail.title),
            tasks: mail.tasks,
            summary: providerOutput(mail.summary),
        }),
    }),
]);

function mergeStep(
    original: object,
    patch: Record<string, unknown>,
    resolvePin: (id: string) => ProviderPin,
) {
    const merged: Record<string, unknown> = { ...original };
    for (const [field, value] of Object.entries(patch)) {
        if (field === "provider" && typeof value === "string") {
            merged[field] = resolvePin(value);
        } else if (value !== null && typeof value === "object") {
            const current = merged[field];
            const nested: Record<string, unknown> = {
                ...(current && typeof current === "object" ? current : {}),
                ...value,
            };
            for (const [key, entry] of Object.entries(value)) {
                if (
                    entry === null &&
                    (field === "prompt" || field === "outputFormat")
                ) {
                    delete nested[key];
                }
            }
            merged[field] = nested;
        } else {
            merged[field] = value;
        }
    }
    return merged;
}

/** Apply a channel-specific patch and resolve provider ids before validating the settings. */
export async function changedProfileSettings(input: {
    actor: ActorContext;
    ownerUserId: string;
    scope: ProfileScope;
    channel: ProfileChannel;
    settings: ProfileSettings;
    changes: z.infer<typeof profileChanges> | undefined;
    validateUnchangedPins?: false;
    resolvePin: (id: string, step: string) => ProviderPin;
}): Promise<ProfileSettings> {
    const { channel, settings, resolvePin } = input;
    const parsed = (channel === "audio" ? audioChanges : mailChanges).safeParse(
        input.changes ?? {},
    );
    if (!parsed.success)
        throw new McpToolError(`Invalid changes for the ${channel} profile`);
    const patches = new Map(Object.entries(parsed.data));
    const updatedPins = new Set<string>();
    const steps = Object.fromEntries(
        Object.entries(settings.steps).map(([step, value]) => {
            const patch = patches.get(step);
            if (!patch) return [step, value];
            const previousPin = "provider" in value ? value.provider : null;
            return [
                step,
                mergeStep(value, patch, (id) => {
                    if (previousPin?.credentialId === id) return previousPin;
                    updatedPins.add(step);
                    return resolvePin(id, step);
                }),
            ];
        }),
    );
    const merged = parseProfileSettings(channel, { ...settings, steps });
    await validateProfileProviderPins({
        actorUserId: input.actor.actorId,
        profileOwnerUserId: input.ownerUserId,
        profileScope: input.scope,
        settings: merged,
        changedSteps: updatedPins,
        onlyChanged: input.validateUnchangedPins === false,
    });
    return merged;
}
