// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, expect, it, vi } from "vitest";
import { ImportDialog } from "@/components/almanac/import-dialog";
import { PeopleList } from "@/components/people/people-list";
import { PersonActions } from "@/components/people/person-actions";
import { SpeakerPicker } from "@/components/people/speaker-picker";
import { SpeakerTags } from "@/components/people/speaker-tags";
import { translatedSourceMessage } from "@/lib/i18n/messages";

const { locale } = vi.hoisted(() => ({
    locale: { current: "en" as "en" | "cs-CZ" },
}));

vi.mock("next-intl", async (actual) => ({
    ...(await actual<Record<string, unknown>>()),
    useLocale: () => locale.current,
    useExtracted:
        () =>
        (
            message: string | { id: string; message: string },
            values?: Record<string, string | number>,
        ) =>
            translatedSourceMessage(
                locale.current,
                typeof message === "string" ? message : message.message,
                values,
            ),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ refresh: vi.fn() }),
}));

const name = "Acme Platform";
const issue = {
    status: "warn",
    reason: "product",
    suggestion: { kind: "entity", typeKey: "product" },
} as const;
const warning = "This looks like a product or system.";
const addThing = "Add as Product or system";
const addPerson = "Add as a person anyway";

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    locale.current = "en";
});

function button(name: string) {
    return screen.getByRole("button", {
        name: translatedSourceMessage(locale.current, name),
    });
}

function field(name: string) {
    return screen.getByRole("textbox", {
        name: translatedSourceMessage(locale.current, name),
    });
}

function type(input: HTMLElement, value: string) {
    fireEvent.change(input, { target: { value } });
}

function nameResponse(reason = "product") {
    return Response.json(
        {
            code: "PERSON_NAME_CHECK",
            error: "Review this name",
            details: {
                reason,
                ...(reason === "product" && { suggestion: issue.suggestion }),
            },
        },
        { status: 422 },
    );
}

it.each([
    "product",
    "email",
])("focuses the next control and describes an add form issue for %s", async (reason) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(nameResponse(reason)));
    render(<PeopleList people={[]} />);
    fireEvent.click(button("Add your first person"));
    const input = field("Name of the person to add");
    type(input, reason === "email" ? "mira@example.test" : name);
    const submit = button("Add person");
    submit.focus();
    fireEvent.click(submit);
    const notice = await screen.findByText(
        reason === "email"
            ? "Enter the person's name and add the email address on their page."
            : warning,
    );
    await waitFor(() =>
        expect(document.activeElement).toBe(
            reason === "email" ? input : button(addThing),
        ),
    );
    expect(notice.id).toBeTruthy();
    expect(input.getAttribute("aria-describedby")).toBe(notice.id);
});

it("keeps a dirty email open on the original person after adding a thing", async () => {
    const fetch = vi
        .fn()
        .mockResolvedValueOnce(nameResponse())
        .mockResolvedValueOnce(Response.json({ entity: {} }))
        .mockResolvedValueOnce(Response.json({ person: {} }));
    vi.stubGlobal("fetch", fetch);
    render(
        <PersonActions
            person={{ id: "p", displayName: "Mira Vale", primaryEmail: null }}
        />,
    );
    fireEvent.click(button("Rename"));
    type(field("Name"), name);
    type(field("Email"), "mira@example.test");
    fireEvent.click(button("Save"));
    fireEvent.click(await screen.findByRole("button", { name: addThing }));
    await waitFor(() =>
        expect(field("Name")).toHaveProperty("value", "Mira Vale"),
    );
    expect(field("Email")).toHaveProperty("value", "mira@example.test");
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
        displayName: name,
        entityTypeKey: "product",
    });
    fireEvent.click(button("Save"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({
        displayName: "Mira Vale",
        primaryEmail: "mira@example.test",
    });
});

it("discards a delayed preview after editing and submits only the fresh row's key", async () => {
    const delayed = Promise.withResolvers<Response>();
    const preview = (value: string, previewKey: string) =>
        Response.json({
            rows: [
                {
                    name: value,
                    typeKey: "person",
                    line: 1,
                    nicknames: [],
                    status: "create",
                    previewKey,
                    personNameCheck: { status: "warn", reason: "single_name" },
                },
            ],
            problems: [],
        });
    const fetch = vi
        .fn()
        .mockReturnValueOnce(delayed.promise)
        .mockResolvedValueOnce(preview("Nera", "new-row-key"))
        .mockResolvedValueOnce(
            Response.json({ created: 1, nicknamesAdded: 0 }),
        );
    vi.stubGlobal("fetch", fetch);
    render(<ImportDialog open onOpenChange={vi.fn()} typeLabels={{}} />);
    type(field("List to import"), "person: Mira");
    fireEvent.click(button("Preview"));
    type(field("List to import"), "person: Nera, Mira");
    await act(async () => delayed.resolve(preview("Mira", "old-row-key")));
    expect(screen.queryByText("Mira")).toBeNull();
    fireEvent.click(button("Preview"));
    fireEvent.click(await screen.findByRole("button", { name: addPerson }));
    fireEvent.click(button("Import"));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({
        text: "person: Nera, Mira",
        dryRun: false,
        personChoices: [
            { row: 0, previewKey: "new-row-key", confirmedPerson: true },
        ],
    });
});

it.each([
    ["en", "Preview the list again before importing your choices"],
    ["cs-CZ", "Před importem znovu zobrazte náhled seznamu."],
] as const)("restarts a stale import preview in %s", async (language, message) => {
    locale.current = language;
    const text = "person: Mira";
    const personChoice = translatedSourceMessage(language, addPerson);
    const preview = (previewKey: string) =>
        Response.json({
            rows: [
                {
                    name: "Mira",
                    typeKey: "person",
                    line: 1,
                    nicknames: [],
                    status: "create",
                    previewKey,
                    personNameCheck: { status: "warn", reason: "single_name" },
                },
            ],
            problems: [],
        });
    const fetch = vi
        .fn()
        .mockResolvedValueOnce(preview("old-row-key"))
        .mockResolvedValueOnce(
            Response.json(
                {
                    code: "CONFLICT",
                    error: "Preview the list again before importing your choices",
                    details: { reason: "import_preview_changed" },
                },
                { status: 409 },
            ),
        )
        .mockResolvedValueOnce(preview("new-row-key"))
        .mockResolvedValueOnce(
            Response.json({ created: 1, nicknamesAdded: 0 }),
        );
    vi.stubGlobal("fetch", fetch);
    render(<ImportDialog open onOpenChange={vi.fn()} typeLabels={{}} />);
    type(field("List to import"), text);
    fireEvent.click(button("Preview"));
    fireEvent.click(await screen.findByRole("button", { name: personChoice }));
    fireEvent.click(button("Import"));
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(message));
    expect(field("List to import")).toHaveProperty("value", text);
    expect(
        screen.queryByRole("button", {
            name: translatedSourceMessage(language, "Import"),
        }),
    ).toBeNull();
    fireEvent.click(button("Preview"));
    const freshChoice = await screen.findByRole("button", {
        name: personChoice,
    });
    expect(freshChoice.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(freshChoice);
    fireEvent.click(button("Import"));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    expect(JSON.parse(fetch.mock.calls[3][1].body)).toEqual({
        text,
        dryRun: false,
        personChoices: [
            { row: 0, previewKey: "new-row-key", confirmedPerson: true },
        ],
    });
});

it.each([
    "add",
    "rename",
    "speaker",
])("localizes a duplicate thing in Czech from %s", async (surface) => {
    locale.current = "cs-CZ";
    const duplicate = () =>
        Response.json(
            {
                code: "CONFLICT",
                error: "An entity of that type already has that name",
                details: { reason: "name_conflict" },
            },
            { status: 409 },
        );
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/people" && !init?.method)
            return Response.json({ people: [] });
        if (
            init?.body &&
            (String(init.body).includes("entityTypeKey") ||
                url.endsWith("/entities"))
        )
            return duplicate();
        return nameResponse();
    });
    vi.stubGlobal("fetch", fetch);
    if (surface === "add") {
        render(<PeopleList people={[]} />);
        fireEvent.click(button("Add your first person"));
        type(field("Name of the person to add"), name);
        fireEvent.click(button("Add person"));
    } else if (surface === "rename") {
        render(
            <PersonActions
                person={{
                    id: "p",
                    displayName: "Mira Vale",
                    primaryEmail: null,
                }}
            />,
        );
        fireEvent.click(button("Rename"));
        type(field("Name"), name);
        fireEvent.click(button("Save"));
    } else {
        render(
            <SpeakerTags
                recordingId="rec-1"
                source="riffado"
                shownVersion={{ transcriptionId: "tx-1", revision: 1 }}
                speakers={[{ speaker: "speaker_0", label: "Speaker 0" }]}
                attributions={{}}
                onAttributionsChange={vi.fn()}
            />,
        );
        fireEvent.click(button("Speaker 0"));
        await screen.findByText(
            translatedSourceMessage(
                locale.current,
                "No people yet. Enter a name to create one.",
            ),
        );
        type(screen.getByRole("combobox"), name);
        fireEvent.click(button("Create"));
    }
    fireEvent.click(
        await screen.findByRole("button", {
            name: translatedSourceMessage(
                locale.current,
                "{type, select, team {Add as Team} organization {Add as Organization} other {Add as Product or system}}",
                { type: "product" },
            ),
        }),
    );
    await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
            translatedSourceMessage(
                "cs-CZ",
                "An entity of that type already has that name",
            ),
        ),
    );
});

it.each([addPerson, addThing])("offers %s in manual add", async (action) => {
    const fetch = vi
        .fn()
        .mockResolvedValueOnce(
            Response.json(
                {
                    error: "Check this name",
                    code: "PERSON_NAME_CHECK",
                    details: {
                        reason: issue.reason,
                        suggestion: issue.suggestion,
                    },
                },
                { status: 422 },
            ),
        )
        .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal("fetch", fetch);
    render(<PeopleList people={[]} />);
    fireEvent.click(
        screen.getByRole("button", { name: "Add your first person" }),
    );
    fireEvent.change(
        screen.getByRole("textbox", { name: "Name of the person to add" }),
        {
            target: { value: name },
        },
    );
    fireEvent.click(screen.getByRole("button", { name: "Add person" }));
    await screen.findByText(warning);
    expect(screen.getByRole("button", { name: addPerson })).toBeTruthy();
    expect(screen.getByRole("button", { name: addThing })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: action }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const [url, options] = fetch.mock.calls[1];
    expect(JSON.parse(options.body)).toEqual(
        action === addThing
            ? { name, typeKey: "product" }
            : { displayName: name, confirmedPerson: true },
    );
    expect(url).toBe(
        action === addThing ? "/api/knowledge/entities" : "/api/people",
    );
});

it.each([
    addPerson,
    addThing,
])("offers %s in the speaker picker", async (action) => {
    vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(Response.json({ people: [] })),
    );
    const onPick = vi
        .fn()
        .mockResolvedValueOnce(issue)
        .mockResolvedValueOnce(true);
    const onAddThing = vi.fn().mockResolvedValue(true);
    const onClose = vi.fn();
    render(
        <SpeakerPicker
            label="Speaker 0"
            onPick={onPick}
            onAddThing={onAddThing}
            onClose={onClose}
        />,
    );
    await screen.findByText("No people yet. Enter a name to create one.");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: name } });
    const createOption = screen.getByRole("option", {
        name: `Create “${name}”`,
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByText(warning);
    expect(
        screen.queryByText("No people yet. Enter a name to create one."),
    ).toBeNull();
    expect(
        screen.queryByRole("option", { name: `Create “${name}”` }),
    ).toBeNull();
    expect(createOption.isConnected).toBe(true);
    expect(screen.getByRole("button", { name: addPerson })).toBeTruthy();
    expect(screen.getByRole("button", { name: addThing })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: action }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    if (action === addThing) {
        expect(onAddThing).toHaveBeenCalledWith(name, "product");
        expect(onPick).toHaveBeenCalledOnce();
    } else {
        expect(onPick).toHaveBeenLastCalledWith({
            displayName: name,
            confirmedPerson: true,
        });
    }
});
