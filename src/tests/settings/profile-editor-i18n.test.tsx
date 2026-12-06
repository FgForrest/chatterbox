// @vitest-environment jsdom

import {
    cleanup,
    fireEvent,
    render,
    screen,
    within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProfileEditor } from "@/components/settings/profile-editor";
import { translatedSourceMessage } from "@/lib/i18n/messages";
import { AGENDA_PROMPTS_BY_LOCALE } from "@/lib/meetings/agenda-presets";
import { defaultProfileSettings } from "@/lib/profiles/settings";
import { recordingLanguageName } from "@/lib/recordings/language";
import csCzMessages from "../../../messages/cs-CZ.json";
import enMessages from "../../../messages/en.json";

function czechTranslate(
    message: string | { message: string },
    values?: Record<string, string | number>,
) {
    const source = typeof message === "string" ? message : message.message;
    const catalogEntry = Object.entries(enMessages).find(
        ([, value]) => value === source,
    );
    if (!catalogEntry || !(catalogEntry[0] in csCzMessages)) {
        return `MISSING_MESSAGE: ${source}`;
    }
    return translatedSourceMessage("cs-CZ", source, values);
}

vi.mock("next-intl", () => ({
    useExtracted: () => czechTranslate,
    useLocale: () => "cs-CZ",
}));
vi.mock("sonner", () => ({
    toast: { error: vi.fn(), success: vi.fn() },
}));

const profiles = {
    audio: {
        id: "audio-profile",
        name: "Nahrávky",
        description: null,
        channel: "audio" as const,
        scope: "personal" as const,
        isDefault: true,
        version: 1,
        canEdit: true,
        archivedAt: null,
        updatedAt: "2026-10-15T00:00:00.000Z",
        settings: defaultProfileSettings("audio"),
    },
    mail: {
        id: "mail-profile",
        name: "Pošta",
        description: null,
        channel: "mail" as const,
        scope: "personal" as const,
        isDefault: false,
        version: 1,
        canEdit: true,
        archivedAt: null,
        updatedAt: "2026-10-15T00:00:00.000Z",
        settings: defaultProfileSettings("mail"),
    },
};

function expectLanguageOptions(label: string, autoLabel: string) {
    const select = screen.getByRole("combobox", { name: label });
    const options = within(select).getAllByRole<HTMLOptionElement>("option");
    expect(options.find((option) => option.value === "auto")?.textContent).toBe(
        autoLabel,
    );
    expect(options.find((option) => option.value === "cs")?.textContent).toBe(
        "čeština",
    );
    for (const option of options.filter((option) => option.value !== "auto")) {
        expect(option.textContent).toBe(
            recordingLanguageName(option.value, "cs-CZ"),
        );
    }
}

describe("profile editor Czech labels", () => {
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("renders every step and preset without a missing catalog message", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL | Request) => {
                const url = String(input);
                if (url === "/api/settings/ai/providers") {
                    return Response.json({ providers: [] });
                }
                if (url === "/api/settings/ai/organization-providers") {
                    return Response.json({ providers: [] });
                }
                const id = url.endsWith("mail-profile") ? "mail" : "audio";
                return Response.json({
                    profile: profiles[id],
                    builtinPromptsVersion: "test",
                    builtins: {
                        focus: { en: "Focus", "cs-CZ": "Zaměření" },
                        outputFormat: { en: "Format", "cs-CZ": "Formát" },
                    },
                });
            }),
        );

        const { rerender } = render(
            <ProfileEditor
                profileId="audio-profile"
                open
                onOpenChange={() => undefined}
                onSaved={() => undefined}
            />,
        );
        const dialog = await screen.findByRole("dialog", {
            name: "Upravit Nahrávky",
        });
        const descriptionId = dialog.getAttribute("aria-describedby");
        expect(descriptionId).toBeTruthy();
        expect(
            document.getElementById(descriptionId ?? "")?.textContent,
        ).toContain("AI");
        expect(
            screen.getAllByRole("switch", {
                name: "Spouštět automaticky",
            }),
        ).toHaveLength(6);
        expectLanguageOptions("Jazyk výstupu", "Automaticky (podle obsahu)");
        fireEvent.click(screen.getByRole("tab", { name: "Pokročilé" }));
        expectLanguageOptions("Jazyk", "Automatické rozpoznání");
        expectLanguageOptions("Jazyk výstupu", "Automaticky (podle obsahu)");
        expect(
            screen.getAllByRole("switch", {
                name: "Spouštět automaticky",
            }),
        ).toHaveLength(6);

        for (const label of [
            "Přepis",
            "Návrh ořezu",
            "Učení",
            "Název",
            "Témata",
            "Agenda",
            "Shrnutí",
            "Úkoly",
            "Výchozí název",
            "Schůzky",
            "Přednášky",
            "Telefonní hovory",
            "Audioblog",
            "Generátor nápadů",
            "Obecné shrnutí",
            "Zápis ze schůzky",
            "Klíčové body",
        ]) {
            expect(document.body.textContent).toContain(label);
        }
        expect(document.body.textContent).not.toContain("MISSING_MESSAGE");

        rerender(
            <ProfileEditor
                profileId="mail-profile"
                open
                onOpenChange={() => undefined}
                onSaved={() => undefined}
            />,
        );
        await screen.findByRole("dialog", { name: "Upravit Pošta" });
        fireEvent.click(screen.getByRole("tab", { name: "Pokročilé" }));
        expect(screen.queryByRole("heading", { name: "Agenda" })).toBeNull();
        expect(document.body.textContent).toContain("Shrnutí e-mailu");
        expect(document.body.textContent).not.toContain("MISSING_MESSAGE");
    });

    it("edits and restores both localized agenda prompts and the full override", async () => {
        const settings = defaultProfileSettings("audio");
        const saved = vi.fn();
        const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
            if (init?.method === "PUT") {
                settings.steps.agenda = JSON.parse(
                    String(init.body),
                ).settings.steps.agenda;
                return Response.json({ success: true });
            }
            if (url.startsWith("/api/settings/ai/")) {
                return Response.json({
                    providers: url.endsWith("/providers")
                        ? [
                              {
                                  id: "chat",
                                  provider: "custom",
                                  defaultModel: "local",
                              },
                          ]
                        : [],
                });
            }
            return Response.json({
                profile: { ...profiles.audio, settings },
                builtinPromptsVersion: "test",
                builtins: {
                    focus: { en: "Focus", "cs-CZ": "Zaměření" },
                    outputFormat: { en: "Format", "cs-CZ": "Formát" },
                    agenda: AGENDA_PROMPTS_BY_LOCALE,
                },
            });
        });
        vi.stubGlobal("fetch", fetchMock);
        const openEditor = async () => {
            const view = render(
                <ProfileEditor
                    profileId="audio-profile"
                    open
                    onOpenChange={() => undefined}
                    onSaved={saved}
                />,
            );
            await screen.findByRole("dialog", { name: "Upravit Nahrávky" });
            fireEvent.click(screen.getByRole("tab", { name: "Pokročilé" }));
            const section = screen
                .getByRole("heading", { name: "Agenda" })
                .closest("section");
            if (!section) throw new Error("Missing agenda step");
            return { view, agenda: within(section) };
        };
        const first = await openEditor();
        const { agenda } = first;
        const localizedPrompt = translatedSourceMessage("cs-CZ", "Prompt");
        const fullPromptLabel = translatedSourceMessage(
            "cs-CZ",
            "Full agenda prompt",
        );
        const saveLabel = translatedSourceMessage("cs-CZ", "Save profile");
        expect(agenda.queryByRole("switch")).toBeNull();
        expect(
            agenda.getByRole("textbox", { name: localizedPrompt }),
        ).toHaveProperty("value", AGENDA_PROMPTS_BY_LOCALE["cs-CZ"]);
        fireEvent.change(
            agenda.getByRole("textbox", { name: localizedPrompt }),
            {
                target: { value: "Začněte termíny." },
            },
        );
        fireEvent.click(agenda.getByRole("tab", { name: /angličtina/i }));
        expect(
            agenda.getByRole("textbox", { name: localizedPrompt }),
        ).toHaveProperty("value", AGENDA_PROMPTS_BY_LOCALE.en);
        fireEvent.change(
            agenda.getByRole("combobox", { name: "Poskytovatel pro agendu" }),
            {
                target: { value: "personal:chat" },
            },
        );
        fireEvent.change(
            agenda.getByRole("textbox", { name: fullPromptLabel }),
            {
                target: { value: "Group by deadline." },
            },
        );
        fireEvent.click(screen.getByRole("button", { name: saveLabel }));
        await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
        expect(settings.steps.agenda).toEqual({
            provider: { scope: "personal", credentialId: "chat" },
            prompt: { "cs-CZ": "Začněte termíny." },
            fullPrompt: "Group by deadline.",
        });
        first.view.unmount();
        const second = await openEditor();
        fireEvent.click(
            second.agenda.getByRole("button", {
                name: translatedSourceMessage("cs-CZ", "Clear full prompt"),
            }),
        );
        fireEvent.click(
            second.agenda.getByRole("button", {
                name: translatedSourceMessage(
                    "cs-CZ",
                    "Restore default {field}",
                    { field: localizedPrompt },
                ),
            }),
        );
        expect(
            second.agenda.getByRole("textbox", { name: localizedPrompt }),
        ).toHaveProperty("value", AGENDA_PROMPTS_BY_LOCALE["cs-CZ"]);
        fireEvent.click(screen.getByRole("button", { name: saveLabel }));
        await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(2));
        expect(settings.steps.agenda).toMatchObject({
            prompt: {},
            fullPrompt: null,
        });
    }, 15_000);
});
