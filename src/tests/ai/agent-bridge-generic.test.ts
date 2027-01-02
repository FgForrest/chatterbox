import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const DIRECTORY = resolve("agent-bridge");

/** What only this application says: its names, and the words for what it does. */
const APPLICATION_WORDS =
    /chatterbox|klepna|riffado|mynah|almanac|\blearn|transcri(?:pt|be|ption)|meeting|recording|speaker|\bsrc\//i;

/** Old names the bridge still accepts from callers. */
const ACCEPTED_OLD_NAMES = /riffado_mcp|BRIDGE_LEARN_MCP_URL/g;

describe("agent-bridge stays a general wrapper", () => {
    it.each(
        readdirSync(DIRECTORY),
    )("%s says nothing about this application", (file) => {
        const found = readFileSync(resolve(DIRECTORY, file), "utf8")
            .split("\n")
            .map((line, index) => `${index + 1}: ${line.trim()}`)
            .filter((line) =>
                APPLICATION_WORDS.test(line.replace(ACCEPTED_OLD_NAMES, "")),
            );
        expect(found).toEqual([]);
    });
});
