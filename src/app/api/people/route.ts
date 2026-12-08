import { NextResponse } from "next/server";
import { db } from "@/db";
import { requireApiSession } from "@/lib/auth-server";
import { AppError, apiHandler, ErrorCode } from "@/lib/errors";
import {
    addPersonNotes,
    createPerson,
    findPersonByEmail,
    listPeople,
    MAX_DISPLAY_NAME_LENGTH,
} from "@/lib/knowledge/people";
import { assertPersonName } from "@/lib/knowledge/person-name-write";
import { isOwnPerson } from "@/lib/knowledge/person-self";
import { assertOwnScopeWritable, isOrgAccount } from "@/lib/org/config";

const MAX_EMAIL_LENGTH = 320;
const MAX_NOTES_LENGTH = 4000;

export const GET = apiHandler(async (request: Request) => {
    const session = await requireApiSession(request);

    const people = await listPeople(session.user.id);
    return NextResponse.json({
        people: people.map((person) => ({
            ...person,
            self: isOwnPerson(person.primaryEmail, session.user.email),
        })),
    });
});

export const POST = apiHandler(async (request: Request) => {
    const session = await requireApiSession(request);

    const body = (await request.json().catch(() => null)) as {
        displayName?: unknown;
        primaryEmail?: unknown;
        notes?: unknown;
        confirmedPerson?: unknown;
    } | null;

    const displayName = readString(
        body?.displayName,
        MAX_DISPLAY_NAME_LENGTH,
        "name",
    );
    if (!displayName) {
        throw new AppError(
            ErrorCode.MISSING_REQUIRED_FIELD,
            "A person needs a name",
            400,
            { field: "displayName" },
        );
    }
    const primaryEmail = readString(
        body?.primaryEmail,
        MAX_EMAIL_LENGTH,
        "email",
    );
    const notes = readString(body?.notes, MAX_NOTES_LENGTH, "notes");

    await assertOwnScopeWritable(session.user.id);
    await assertPersonName(
        db,
        session.user.id,
        displayName,
        body?.confirmedPerson === true,
    );

    // Two people with one address is always a mistake rather than an intent,
    // and catching it here is friendlier than surfacing a unique violation.
    if (primaryEmail) {
        const existing = await findPersonByEmail(session.user.id, primaryEmail);
        if (existing) {
            throw new AppError(
                ErrorCode.CONFLICT,
                `${existing.displayName} already has that email address`,
                409,
                { field: "primaryEmail" },
            );
        }
    }

    // The organization account's people are shared records; its notes, like
    // anyone's on an Organization person, are kept apart from the record.
    const isOrg = await isOrgAccount(session.user.id);
    const person = await createPerson({
        userId: session.user.id,
        createdByUserId: session.user.id,
        displayName,
        primaryEmail,
        notes: isOrg ? null : notes,
    });
    if (isOrg && notes) {
        await addPersonNotes(person.id, session.user.id, notes);
        person.notes = notes;
    }

    return NextResponse.json({ person }, { status: 201 });
});

function readString(
    value: unknown,
    maxLength: number,
    field: string,
): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            `Expected ${field} to be text`,
            400,
            { field },
        );
    }
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.length > maxLength) {
        throw new AppError(
            ErrorCode.INVALID_INPUT,
            `That ${field} is too long`,
            400,
            { field },
        );
    }
    return trimmed;
}
