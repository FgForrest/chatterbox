import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodemailer from "nodemailer";
import type { SMTPServer } from "smtp-server";
import { afterEach, expect, it, vi } from "vitest";
import { createReceiver } from "@/lib/mail/receiver/receiver";
import { AllowedSources } from "@/lib/mail/receiver/sources";

vi.mock("node:fs/promises", async (importOriginal) => {
    const original = await importOriginal<{ readFile: typeof readFile }>();
    return { ...original, readFile: vi.fn(original.readFile) };
});

const sender = "author@example.com";
const recipient = "inbox@example.org";
const raw = Buffer.from(
    `From: ${sender}\r\nTo: ${recipient}\r\n\r\nMessage text.\r\n`,
);
let receiver: SMTPServer | undefined;
let spool = "";

afterEach(async () => {
    if (receiver) {
        const server = receiver;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        receiver = undefined;
    }
    if (spool) rmSync(spool, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

async function start(maxQueuedMessages: number) {
    spool = mkdtempSync(join(tmpdir(), "mail-receiver-"));
    const sources = new AllowedSources("127.0.0.1/32");
    await sources.refresh();
    const server = createReceiver({
        domain: "example.org",
        hostname: "mx.example.org",
        ingestUrl: "http://app.example.org",
        ingestSecret: "test",
        maxMessageBytes: 1024,
        sources,
        spoolDir: spool,
        maxConcurrentIngests: 1,
        maxQueuedMessages,
        log: () => {},
    });
    receiver = server;
    await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.server.address() as AddressInfo;
    const client = nodemailer.createTransport({
        host: "127.0.0.1",
        port,
        ignoreTLS: true,
    });
    return {
        port,
        send: () =>
            client.sendMail({ envelope: { from: sender, to: recipient }, raw }),
    };
}

it("keeps queued messages on the spool and temporarily defers excess SMTP DATA", async () => {
    const appBusy = Promise.withResolvers<void>();
    const fetch = vi.fn(async () => {
        await appBusy.promise;
        return Response.json({ accepted: [] });
    });
    vi.stubGlobal("fetch", fetch);
    const { send } = await start(1);
    const senders = [send()];
    try {
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        senders.push(send());
        await vi.waitFor(() => {
            const dirs = readdirSync(spool);
            expect(dirs).toHaveLength(2);
            expect(
                dirs.map(
                    (dir) => statSync(join(spool, dir, "message.eml")).size,
                ),
            ).toEqual([raw.length, raw.length]);
        });
        await expect(send()).rejects.toMatchObject({ responseCode: 452 });
        expect(readFile).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(readdirSync(spool)).toHaveLength(2);
    } finally {
        appBusy.resolve();
        await Promise.allSettled(senders);
    }
    const results = await Promise.all(senders);
    expect(results.map(({ accepted }) => accepted)).toEqual([
        [recipient],
        [recipient],
    ]);
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(readdirSync(spool)).toEqual([]);
    await expect(send()).resolves.toMatchObject({ accepted: [recipient] });
});

it("releases a spool slot when the client disconnects during SMTP DATA", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ accepted: [] }));
    const { port, send } = await start(0);
    const socket = connect(port, "127.0.0.1");
    try {
        await once(socket, "data");
        socket.resume();
        socket.write(
            `EHLO example.com\r\nMAIL FROM:<${sender}>\r\nRCPT TO:<${recipient}>\r\nDATA\r\n`,
        );
        await vi.waitFor(() => expect(readdirSync(spool)).toHaveLength(1));
    } finally {
        socket.destroy();
    }
    await vi.waitFor(() => expect(readdirSync(spool)).toEqual([]));
    await expect(send()).resolves.toMatchObject({ accepted: [recipient] });
});
