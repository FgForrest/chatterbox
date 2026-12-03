import { describe, expect, it } from "vitest";
import { folderChipLabel, folderDisplayName } from "@/lib/folders/labels";
import type { RecordingFolder } from "@/types/folder";

const privateRoot: RecordingFolder = {
    id: "private",
    parentId: null,
    name: "Private",
    kind: "private",
    scope: "personal",
    sortOrder: 0,
    version: 0,
};
const organizationRoot: RecordingFolder = {
    ...privateRoot,
    id: "org",
    name: "Public",
    kind: "public",
    scope: "org",
};
const folder = (
    id: string,
    name: string,
    parent: RecordingFolder,
): RecordingFolder => ({
    ...parent,
    id,
    name,
    parentId: parent.id,
    kind: "custom",
});
const acme = folder("acme", "Acme", organizationRoot);
const northwind = folder("northwind", "Northwind", organizationRoot);
const acmePilot = folder("acme-pilot", "Pilot", acme);
const budget = folder("budget", "Budget", acme);
const label = (entry: RecordingFolder) =>
    folderDisplayName(entry, {
        private: "My library",
        organization: "Organization",
    });

describe("folderChipLabel", () => {
    it("shows a unique name alone with the full path for the title", () => {
        expect(
            folderChipLabel(
                budget,
                [privateRoot, organizationRoot, acme, northwind, budget],
                label,
            ),
        ).toEqual({ name: "Budget", path: "Organization / Acme / Budget" });
    });

    it("prefixes both folders that share a name with their parent", () => {
        const northwindPilot = folder("northwind-pilot", "Pilot", northwind);
        const folders = [
            organizationRoot,
            acme,
            northwind,
            acmePilot,
            northwindPilot,
            budget,
        ];
        expect(folderChipLabel(acmePilot, folders, label)).toEqual({
            name: "Acme / Pilot",
            path: "Organization / Acme / Pilot",
        });
        expect(folderChipLabel(northwindPilot, folders, label)).toEqual({
            name: "Northwind / Pilot",
            path: "Organization / Northwind / Pilot",
        });
        expect(folderChipLabel(budget, folders, label).name).toBe("Budget");
    });

    it("compares names case-insensitively and ignores surrounding spaces", () => {
        const shouting = folder("shouting", "PILOT", northwind);
        const padded = folder("padded", " pilot ", budget);
        expect(
            folderChipLabel(
                acmePilot,
                [organizationRoot, acme, northwind, acmePilot, shouting],
                label,
            ).name,
        ).toBe("Acme / Pilot");
        expect(
            folderChipLabel(
                shouting,
                [organizationRoot, acme, northwind, acmePilot, shouting],
                label,
            ).name,
        ).toBe("Northwind / PILOT");
        expect(
            folderChipLabel(
                acmePilot,
                [organizationRoot, acme, budget, acmePilot, padded],
                label,
            ).name,
        ).toBe("Acme / Pilot");
    });

    it("prefixes a duplicated top-level folder with its root's display label", () => {
        const personalAcme = folder("personal-acme", "acme", privateRoot);
        const folders = [privateRoot, organizationRoot, acme, personalAcme];
        expect(folderChipLabel(personalAcme, folders, label)).toEqual({
            name: "My library / acme",
            path: "My library / acme",
        });
        expect(folderChipLabel(acme, folders, label)).toEqual({
            name: "Organization / Acme",
            path: "Organization / Acme",
        });
    });

    it("leaves a root unprefixed when a folder repeats its label", () => {
        const namesake = folder("namesake", "Organization", privateRoot);
        const folders = [privateRoot, organizationRoot, namesake];
        expect(folderChipLabel(organizationRoot, folders, label)).toEqual({
            name: "Organization",
            path: "Organization",
        });
        expect(folderChipLabel(namesake, folders, label).name).toBe(
            "My library / Organization",
        );
    });

    it("builds the path only from the folders it is given", () => {
        expect(folderChipLabel(acmePilot, [acme, acmePilot], label)).toEqual({
            name: "Pilot",
            path: "Acme / Pilot",
        });
    });
});
