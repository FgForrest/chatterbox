// @vitest-environment jsdom

import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogProvider } from "@/components/confirm-dialog";
import type {
    ProviderCardItem,
    ProviderScope,
} from "@/components/settings/provider-card";
import { ProviderFormDialog } from "@/components/settings/provider-form-dialog";
import { ProvidersSection } from "@/components/settings-sections/providers-section";

vi.mock("next-intl", () => ({
    useExtracted: () => (text: string, values?: Record<string, unknown>) =>
        Object.entries(values ?? {}).reduce(
            (result, [key, value]) =>
                result.replace(
                    new RegExp(`\\{${key}(?:, number)?\\}`),
                    String(value),
                ),
            text,
        ),
    useLocale: () => "en-US",
}));
vi.mock("sonner", () => ({
    toast: { error: vi.fn(), success: vi.fn() },
}));

const personalProvider: ProviderCardItem = {
    id: "personal-provider",
    provider: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "whisper-large-v3",
    maxOutputTokens: 4096,
    rate: null,
    disabledAt: null,
    isDefaultTranscription: true,
    isDefaultEnhancement: true,
};

const organizationProvider: ProviderCardItem = {
    id: "org-provider",
    provider: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    maxOutputTokens: 4096,
    rate: null,
    disabledAt: null,
    isDefaultTranscription: true,
    isDefaultEnhancement: true,
    isDefaultLearn: true,
    isDefaultTopics: true,
    isDefaultTitle: true,
};

const titles: Record<ProviderScope, string> = {
    personal: "Your providers",
    organization: "Organization providers",
};

const descriptions: Record<ProviderScope, string> = {
    personal: "Only you can use these keys.",
    organization:
        "Shared with every member. Organization defaults apply until a member chooses another provider. Keys are write-only.",
};

const collections: Record<ProviderScope, string> = {
    personal: "/api/settings/ai/providers",
    organization: "/api/settings/ai/organization-providers",
};

interface RequestRecord {
    url: string;
    method: string;
    body: Record<string, unknown> | null;
}

let personal: ProviderCardItem[];
let organization: ProviderCardItem[];
let manager: boolean;
let requests: RequestRecord[];
let mutationGate: Promise<Response> | null;

function providerFor(scope: ProviderScope): ProviderCardItem {
    return scope === "personal" ? personalProvider : organizationProvider;
}

function recordRequest(url: string, init?: RequestInit): RequestRecord {
    const body = init?.body ? (JSON.parse(String(init.body)) as object) : null;
    const record = {
        url,
        method: init?.method ?? "GET",
        body: body as Record<string, unknown> | null,
    };
    requests.push(record);
    return record;
}

function installFetch() {
    vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            if (
                url === "/api/settings/ai/providers?includeDisabled=true" &&
                method === "GET"
            ) {
                return Response.json({ providers: personal });
            }
            if (
                url === "/api/settings/ai/organization-providers" &&
                method === "GET"
            ) {
                return Response.json({
                    providers: organization.map((provider) => ({
                        ...provider,
                        apiKey: "never-render-this-secret",
                    })),
                });
            }
            if (url === "/api/settings/ai/organization-providers/usage") {
                if (!manager) {
                    return Response.json(
                        { error: "Capability required" },
                        { status: 403 },
                    );
                }
                return Response.json({
                    members: [
                        {
                            userId: "member-1",
                            email: "member@example.test",
                            calls: 12,
                            estimatedCostUsd: "1.250000000",
                        },
                    ],
                });
            }
            if (
                url ===
                    "/api/settings/ai/organization-providers/org-provider" &&
                method === "GET"
            ) {
                return Response.json({ memberDefaultCount: 2 });
            }
            const request = recordRequest(url, init);
            if (method === "PUT" && request.body?.disabled !== undefined) {
                const target = url.includes("organization-providers")
                    ? organization
                    : personal;
                const id = decodeURIComponent(url.split("/").at(-1) ?? "");
                const disabled = request.body.disabled === true;
                const index = target.findIndex(
                    (provider) => provider.id === id,
                );
                if (index >= 0) {
                    target[index] = {
                        ...target[index],
                        disabledAt: disabled ? new Date().toISOString() : null,
                    };
                }
            }
            if (method === "PUT" && url.includes("organization-providers")) {
                organization = organization.map((provider) => ({
                    ...provider,
                    ...(request.body?.isDefaultTranscription === true
                        ? {
                              isDefaultTranscription:
                                  provider.id === url.split("/").at(-1),
                          }
                        : {}),
                    ...(request.body?.isDefaultEnhancement === true
                        ? {
                              isDefaultEnhancement:
                                  provider.id === url.split("/").at(-1),
                          }
                        : {}),
                }));
            }
            if (mutationGate && (method === "PUT" || method === "DELETE")) {
                return mutationGate;
            }
            return Response.json({ success: true, provider: { id: "new" } });
        }),
    );
}

function renderSection() {
    return render(
        <ConfirmDialogProvider>
            <ProvidersSection initialProviders={personal} />
        </ConfirmDialogProvider>,
    );
}

async function cardFor(scope: ProviderScope) {
    return screen.findByRole("region", { name: titles[scope] });
}

async function confirmAction(label: string) {
    fireEvent.click(await screen.findByRole("button", { name: label }));
}

beforeEach(() => {
    personal = [{ ...personalProvider }];
    organization = [{ ...organizationProvider }];
    manager = true;
    requests = [];
    mutationGate = null;
    installFetch();
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe.each([
    "personal",
    "organization",
] as const)("%s provider card", (scope) => {
    it("shows the scoped header, icon, description, and one Add button", async () => {
        renderSection();
        const card = await cardFor(scope);
        expect(within(card).getByText(titles[scope])).toBeTruthy();
        expect(within(card).getByText(descriptions[scope])).toBeTruthy();
        expect(within(card).getByTestId(`${scope}-provider-icon`)).toBeTruthy();
        expect(
            within(card).getAllByRole("button", { name: /Add .*provider/i }),
        ).toHaveLength(1);
    });

    it("shows a compact empty state without a second Add button", async () => {
        if (scope === "personal") personal = [];
        else organization = [];
        renderSection();
        const card = await cardFor(scope);
        const expected =
            scope === "personal"
                ? "No providers yet. Add one to transcribe and summarize."
                : "No Organization providers yet.";
        expect(within(card).getByText(expected)).toBeTruthy();
        expect(
            within(card).getAllByRole("button", { name: /Add .*provider/i }),
        ).toHaveLength(1);
    });

    it("opens the duplicate form and posts a copy to the scoped route", async () => {
        renderSection();
        const provider = providerFor(scope);
        const card = await cardFor(scope);
        fireEvent.click(
            within(card).getByRole("button", {
                name: `Duplicate ${provider.provider} · ${provider.defaultModel}`,
            }),
        );
        expect(
            await screen.findByRole("heading", {
                name: "Duplicate AI Provider",
            }),
        ).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Add Copy" }));
        await waitFor(() => {
            expect(requests).toContainEqual(
                expect.objectContaining({
                    url: collections[scope],
                    method: "POST",
                    body: expect.objectContaining({
                        copyKeyFrom: provider.id,
                        provider: provider.provider,
                    }),
                }),
            );
        });
    });

    it("duplicates a disabled provider with a checked role default", async () => {
        const disabledProvider = {
            ...providerFor(scope),
            disabledAt: new Date().toISOString(),
        };
        if (scope === "personal") personal = [disabledProvider];
        else organization = [disabledProvider];
        renderSection();
        const provider = disabledProvider;
        const card = await cardFor(scope);
        fireEvent.click(
            within(card).getByRole("button", {
                name: `Duplicate ${provider.provider} · ${provider.defaultModel}`,
            }),
        );
        const roleLabel =
            scope === "personal"
                ? "Use for summaries"
                : "Organization default for summaries";
        const roleCheckbox = await screen.findByRole("checkbox", {
            name: roleLabel,
        });
        expect((roleCheckbox as HTMLInputElement).disabled).toBe(false);
        fireEvent.click(roleCheckbox);
        fireEvent.click(screen.getByRole("button", { name: "Add Copy" }));

        await waitFor(() => {
            expect(requests).toContainEqual(
                expect.objectContaining({
                    url: collections[scope],
                    method: "POST",
                    body: expect.objectContaining({
                        copyKeyFrom: provider.id,
                        isDefaultEnhancement: true,
                    }),
                }),
            );
        });
    });

    it("disables Duplicate and Edit while the row mutation runs", async () => {
        const disabledProvider = {
            ...providerFor(scope),
            disabledAt: new Date().toISOString(),
        };
        if (scope === "personal") personal = [disabledProvider];
        else organization = [disabledProvider];
        let finishMutation: ((response: Response) => void) | undefined;
        mutationGate = new Promise<Response>((resolve) => {
            finishMutation = resolve;
        });
        renderSection();
        const card = await cardFor(scope);
        const label = `${disabledProvider.provider} · ${disabledProvider.defaultModel}`;
        fireEvent.click(
            within(card).getByRole("button", { name: `Enable ${label}` }),
        );

        await waitFor(() => {
            const duplicate = within(card).getByRole("button", {
                name: `Duplicate ${label}`,
            });
            const edit = within(card).getByRole("button", {
                name: `Edit ${label}`,
            });
            expect((duplicate as HTMLButtonElement).disabled).toBe(true);
            expect((edit as HTMLButtonElement).disabled).toBe(true);
        });
        finishMutation?.(
            Response.json({ success: true, provider: { id: "new" } }),
        );
        await waitFor(() => {
            const duplicate = within(card).getByRole("button", {
                name: `Duplicate ${label}`,
            });
            expect((duplicate as HTMLButtonElement).disabled).toBe(false);
        });
    });

    it("opens the edit form and puts changes to the scoped route", async () => {
        renderSection();
        const provider = providerFor(scope);
        const card = await cardFor(scope);
        fireEvent.click(
            within(card).getByRole("button", {
                name: `Edit ${provider.provider} · ${provider.defaultModel}`,
            }),
        );
        expect(
            await screen.findByRole("heading", {
                name: "Edit AI Provider",
            }),
        ).toBeTruthy();
        fireEvent.click(
            screen.getByRole("button", { name: "Update Provider" }),
        );
        await waitFor(() => {
            expect(requests).toContainEqual(
                expect.objectContaining({
                    url: `${collections[scope]}/${provider.id}`,
                    method: "PUT",
                }),
            );
        });
        const update = requests.find(
            (request) =>
                request.url === `${collections[scope]}/${provider.id}` &&
                request.method === "PUT",
        );
        expect(update?.body).not.toHaveProperty("isDefaultTranscription");
        expect(update?.body).not.toHaveProperty("isDefaultEnhancement");
    });

    it.each([
        ["12000", 12000],
        ["", null],
    ])("saves an edited output limit of %j", async (text, value) => {
        renderSection();
        const provider = providerFor(scope);
        const card = await cardFor(scope);
        fireEvent.click(
            within(card).getByRole("button", {
                name: `Edit ${provider.provider} · ${provider.defaultModel}`,
            }),
        );
        const limit = await screen.findByRole("spinbutton", {
            name: "Max output tokens",
        });
        expect((limit as HTMLInputElement).value).toBe("4096");
        fireEvent.change(limit, { target: { value: text } });
        fireEvent.click(
            screen.getByRole("button", { name: "Update Provider" }),
        );
        await waitFor(() =>
            expect(requests).toContainEqual(
                expect.objectContaining({
                    url: `${collections[scope]}/${provider.id}`,
                    method: "PUT",
                    body: expect.objectContaining({ maxOutputTokens: value }),
                }),
            ),
        );
    });

    it("starts with images off and saves that the model reads them", async () => {
        renderSection();
        const provider = providerFor(scope);
        const card = await cardFor(scope);
        fireEvent.click(
            within(card).getByRole("button", {
                name: `Edit ${provider.provider} · ${provider.defaultModel}`,
            }),
        );
        const box = await screen.findByRole("checkbox", {
            name: "The model reads images",
        });
        expect((box as HTMLInputElement).checked).toBe(false);
        fireEvent.click(box);
        fireEvent.click(
            screen.getByRole("button", { name: "Update Provider" }),
        );
        await waitFor(() =>
            expect(requests).toContainEqual(
                expect.objectContaining({
                    url: `${collections[scope]}/${provider.id}`,
                    method: "PUT",
                    body: expect.objectContaining({ readsImages: true }),
                }),
            ),
        );
    });

    it.each([
        "Codex",
        "Claude Code",
    ])("does not offer images for %s, whose bridge drops them", async (name) => {
        const bridge = { ...providerFor(scope), provider: name };
        if (scope === "personal") personal = [bridge];
        else organization = [bridge];
        renderSection();
        fireEvent.click(
            await screen.findByRole("button", {
                name: `Edit ${name} · ${bridge.defaultModel}`,
            }),
        );
        await screen.findByRole("spinbutton", { name: "Max output tokens" });
        expect(
            screen.queryByRole("checkbox", { name: "The model reads images" }),
        ).toBeNull();
    });

    it("confirms disabling and enables immediately", async () => {
        renderSection();
        const provider = providerFor(scope);
        let card = await cardFor(scope);
        fireEvent.click(
            within(card).getByRole("button", {
                name: `Disable ${provider.provider} · ${provider.defaultModel}`,
            }),
        );
        const confirmation =
            scope === "personal"
                ? "Transcription and Summaries use this provider. They stop with an error until you enable it again or choose another provider."
                : "This provider is the Organization default for Transcription, Summaries, Learn, Topics, and Titles. Members following those defaults will stop until it is enabled or another default is chosen. Members who chose it as their own default: 2. Their runs will also stop until they choose another provider.";
        expect(await screen.findByText(confirmation)).toBeTruthy();
        await confirmAction("Disable");
        await waitFor(() => {
            expect(requests).toContainEqual({
                url: `${collections[scope]}/${provider.id}`,
                method: "PUT",
                body: { disabled: true },
            });
        });
        card = await cardFor(scope);
        expect(within(card).getByText("Disabled")).toBeTruthy();
        if (scope === "organization") {
            expect(
                within(card).getByText("Disabled Organization default"),
            ).toBeTruthy();
        }
        fireEvent.click(
            within(card).getByRole("button", {
                name: `Enable ${provider.provider} · ${provider.defaultModel}`,
            }),
        );
        await waitFor(() => {
            expect(requests).toContainEqual({
                url: `${collections[scope]}/${provider.id}`,
                method: "PUT",
                body: { disabled: false },
            });
        });
    });

    it("confirms deletion and sends it to the scoped route", async () => {
        renderSection();
        const provider = providerFor(scope);
        const card = await cardFor(scope);
        fireEvent.click(
            within(card).getByRole("button", {
                name: `Delete ${provider.provider} · ${provider.defaultModel}`,
            }),
        );
        if (scope === "organization") {
            expect(
                await screen.findByText(
                    "Profiles that pin it will stop with an error until another provider is selected. Members who chose it as their own default: 2. Their runs will stop until they choose another provider.",
                ),
            ).toBeTruthy();
        }
        await confirmAction("Delete");
        await waitFor(() => {
            expect(requests).toContainEqual({
                url: `${collections[scope]}/${provider.id}`,
                method: "DELETE",
                body: null,
            });
        });
    });

    it("shows Disabled on a disabled provider", async () => {
        const disabled = {
            ...providerFor(scope),
            disabledAt: new Date().toISOString(),
        };
        if (scope === "personal") personal = [disabled];
        else organization = [disabled];
        renderSection();
        const card = await cardFor(scope);
        expect(within(card).getByText("Disabled")).toBeTruthy();
    });

    it.each([
        "add",
        "edit",
        "duplicate",
    ] as const)("renders the shared form in %s mode", (mode) => {
        const source = mode === "add" ? null : providerFor(scope);
        let expected = "Duplicate AI Provider";
        if (mode === "add") expected = "Add AI Provider";
        else if (mode === "edit") expected = "Edit AI Provider";
        render(
            <ProviderFormDialog
                scope={scope}
                mode={mode}
                provider={source}
                open
                onOpenChange={vi.fn()}
                onSuccess={vi.fn()}
            />,
        );
        expect(screen.getByRole("heading", { name: expected })).toBeTruthy();
        const limit = screen.getByRole("spinbutton", {
            name: "Max output tokens",
        }) as HTMLInputElement;
        expect(limit.value).toBe(mode === "add" ? "" : "4096");
        expect(limit.min).toBe("256");
        expect(limit.max).toBe("200000");

        if (scope === "personal") {
            expect(screen.getByText("Use for transcription")).toBeTruthy();
            expect(screen.getByText("Use for summaries")).toBeTruthy();
        } else {
            expect(
                screen.getByText("Organization default for transcription"),
            ).toBeTruthy();
            expect(
                screen.getByText("Organization default for summaries"),
            ).toBeTruthy();
            expect(
                screen.getByText("Organization default for Learn"),
            ).toBeTruthy();
            expect(
                screen.getByText("Organization default for topics"),
            ).toBeTruthy();
            expect(
                screen.getByText("Organization default for titles"),
            ).toBeTruthy();
        }
    });
});

describe("provider Default Model validation", () => {
    it("shows an inline error for an enhancement-capable provider", async () => {
        const source = {
            ...personalProvider,
            provider: "Custom",
            defaultModel: null,
        };
        render(
            <ProviderFormDialog
                scope="personal"
                mode="edit"
                provider={source}
                open
                onOpenChange={vi.fn()}
                onSuccess={vi.fn()}
            />,
        );

        fireEvent.click(
            screen.getByRole("button", { name: "Update Provider" }),
        );

        expect((await screen.findByRole("alert")).textContent).toBe(
            "Enter a default model. Summaries, titles, topics and Learn run on it.",
        );
        expect(requests).toHaveLength(0);
    });

    it("allows a transcription-only provider without a Default Model", async () => {
        const source = {
            ...personalProvider,
            provider: "ElevenLabs",
            defaultModel: null,
        };
        render(
            <ProviderFormDialog
                scope="personal"
                mode="edit"
                provider={source}
                open
                onOpenChange={vi.fn()}
                onSuccess={vi.fn()}
            />,
        );

        fireEvent.click(
            screen.getByRole("button", { name: "Update Provider" }),
        );

        await waitFor(() => {
            expect(requests).toContainEqual(
                expect.objectContaining({
                    url: "/api/settings/ai/providers/personal-provider",
                    method: "PUT",
                    body: expect.objectContaining({ defaultModel: null }),
                }),
            );
        });
        expect(screen.queryByRole("alert")).toBeNull();
    });
});

describe("Organization provider permissions and usage", () => {
    it("shows a read-only card without actions or Add", async () => {
        manager = false;
        renderSection();
        const card = await cardFor("organization");
        expect(await within(card).findByText("Read-only")).toBeTruthy();
        expect(within(card).queryByRole("button")).toBeNull();
        expect(within(card).getByText("OpenAI")).toBeTruthy();
        expect(within(card).getByText("Transcription")).toBeTruthy();
        expect(within(card).getByText("Summaries")).toBeTruthy();
        expect(within(card).getByText("Learn")).toBeTruthy();
        expect(within(card).getByText("Topics")).toBeTruthy();
        expect(within(card).getByText("Titles")).toBeTruthy();
        expect(within(card).queryByText("never-render-this-secret")).toBeNull();
    });

    it("keeps usage per member inside the Organization card", async () => {
        renderSection();
        const card = await cardFor("organization");
        expect(
            await within(card).findByText("member@example.test"),
        ).toBeTruthy();
        expect(within(card).getByText("12")).toBeTruthy();
        expect(within(card).getByText("$1.25")).toBeTruthy();
    });
});

describe("Organization fallback notices", () => {
    function withoutDefaults() {
        personal = [];
        organization = [
            {
                ...organizationProvider,
                isDefaultTranscription: false,
                isDefaultEnhancement: false,
                isDefaultLearn: false,
                isDefaultTopics: false,
                isDefaultTitle: false,
            },
        ];
    }

    it.each([
        ["transcription", "isDefaultTranscription"],
        ["summaries", "isDefaultEnhancement"],
    ] as const)("shows the manager notice and makes the fallback the default for %s", async (role, field) => {
        withoutDefaults();
        renderSection();
        const card = await cardFor("organization");
        const notice = `No Organization default for ${role}. Members without their own choice use OpenAI · gpt-4o-mini.`;
        expect(await within(card).findByText(notice)).toBeTruthy();
        fireEvent.click(
            within(card).getByRole("button", {
                name: `Make Organization default for ${role}`,
            }),
        );
        await waitFor(() => {
            expect(requests).toContainEqual({
                url: `${collections.organization}/org-provider`,
                method: "PUT",
                body: { [field]: true },
            });
            expect(within(card).queryByText(notice)).toBeNull();
        });
    });

    it("warns managers when neither role has a suitable enabled provider", async () => {
        withoutDefaults();
        organization[0].disabledAt = new Date();
        renderSection();
        const card = await cardFor("organization");
        expect(
            await within(card).findByText(
                "Members without their own provider cannot transcribe. Add an Organization provider or choose a default.",
            ),
        ).toBeTruthy();
        expect(
            within(card).getByText(
                "Members without their own provider cannot summarize. Add an Organization provider or choose a default.",
            ),
        ).toBeTruthy();
        expect(
            within(card).queryByRole("button", {
                name: /Make Organization default/,
            }),
        ).toBeNull();
    });

    it("shows the actual fallback badges to members without manager notices", async () => {
        withoutDefaults();
        manager = false;
        renderSection();
        const card = await cardFor("organization");
        expect(
            await within(card).findByText("Used for your transcription"),
        ).toBeTruthy();
        expect(within(card).getByText("Used for your summaries")).toBeTruthy();
        expect(within(card).queryByText(/No Organization default/)).toBeNull();
        expect(within(card).queryByRole("button")).toBeNull();
    });

    it("does not label an Organization chat fallback when the member's own implicit chat provider wins", async () => {
        withoutDefaults();
        personal = [
            {
                ...personalProvider,
                isDefaultTranscription: false,
                isDefaultEnhancement: false,
            },
        ];
        manager = false;
        renderSection();
        const card = await cardFor("organization");
        expect(
            await within(card).findByText("Used for your transcription"),
        ).toBeTruthy();
        expect(within(card).queryByText("Used for your summaries")).toBeNull();
    });
});

describe.each([
    "personal",
    "organization",
] as const)("%s answer cap visibility", (scope) => {
    it("hides answer limits for transcription-only providers", () => {
        render(
            <ProviderFormDialog
                scope={scope}
                mode="edit"
                provider={{
                    ...providerFor(scope),
                    provider: "ElevenLabs",
                    defaultModel: "scribe_v2",
                }}
                open
                onOpenChange={vi.fn()}
                onSuccess={vi.fn()}
            />,
        );
        expect(
            screen.queryByRole("spinbutton", { name: "Max output tokens" }),
        ).toBeNull();
    });
    it("explains that the limit never applies to transcription", () => {
        render(
            <ProviderFormDialog
                scope={scope}
                mode="edit"
                provider={providerFor(scope)}
                open
                onOpenChange={vi.fn()}
                onSuccess={vi.fn()}
            />,
        );
        expect(
            screen.getByText(
                "Limits AI answers (summaries, titles, chapters and Learn), never transcription. Set this if your model requires an output limit; leave empty for no provider cap.",
            ),
        ).toBeTruthy();
    });
});
