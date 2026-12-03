// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ItemFolderChip } from "@/components/items/item-folder-chip";
import { ItemFolderChipBody } from "@/components/items/item-folder-chip-body";
import type { FolderMarkKind } from "@/components/sharing/shared-folder-icon";

vi.mock("next-intl", () => ({
    useExtracted: () => (_message: string, values: { folder: string }) =>
        `Remove from ${values.folder}`,
}));
afterEach(cleanup);

const MARKS: [FolderMarkKind, string, string][] = [
    ["private", "lucide-folder", "primary"],
    ["organization", "lucide-users", "organization"],
    ["restricted", "lucide-folder-lock", "restricted"],
    ["shared", "lucide-folder-output", "person-share"],
    ["received", "lucide-folder-input", "person-share"],
];

describe.each(MARKS)("web item folder chip mark=%s", (mark, icon, tone) => {
    it("preserves the existing header markup and actions", () => {
        const onSelect = vi.fn();
        const onRemove = vi.fn();
        const { container, rerender } = render(
            <ItemFolderChip
                name="Planning"
                mark={mark}
                onSelect={onSelect}
                onRemove={onRemove}
            />,
        );
        expect(container.innerHTML).toMatchSnapshot();
        fireEvent.click(screen.getByRole("button", { name: "Planning" }));
        fireEvent.click(
            screen.getByRole("button", { name: "Remove from Planning" }),
        );
        expect(onSelect).toHaveBeenCalledOnce();
        expect(onRemove).toHaveBeenCalledOnce();
        rerender(
            <ItemFolderChip
                name="Planning"
                mark={mark}
                onSelect={onSelect}
                onRemove={onRemove}
                disabled
            />,
        );
        expect(
            screen
                .getByRole("button", { name: "Planning" })
                .hasAttribute("disabled"),
        ).toBe(false);
        expect(
            screen
                .getByRole("button", { name: "Remove from Planning" })
                .hasAttribute("disabled"),
        ).toBe(true);
    });
    it("uses the mark's icon and colour on the chip, its icon and its divider", () => {
        const { container } = render(
            <ItemFolderChip
                name="Planning"
                mark={mark}
                onSelect={() => {}}
                onRemove={() => {}}
            />,
        );
        const chip = container.firstElementChild;
        expect(chip?.classList.contains(`border-${tone}/20`)).toBe(true);
        expect(chip?.classList.contains(`bg-${tone}/5`)).toBe(true);
        expect(
            container.querySelector(`.${icon}.size-3\\.5.text-${tone}`),
        ).toBeTruthy();
        expect(
            screen
                .getByRole("button", { name: "Remove from Planning" })
                .classList.contains(`border-${tone}/15`),
        ).toBe(true);
        for (const [, , other] of MARKS)
            if (other !== tone)
                expect(container.innerHTML).not.toContain(other);
    });
    it("shows the full path on hover without changing the accessible name", () => {
        render(
            <ItemFolderChip
                name="Planning"
                title="Organization / Acme / Planning"
                mark={mark}
                onSelect={() => {}}
            />,
        );
        expect(
            screen
                .getByRole("button", { name: "Planning" })
                .getAttribute("title"),
        ).toBe("Organization / Acme / Planning");
    });
    it("renders the same markup through the provider-free body", () => {
        const { container, rerender } = render(
            <ItemFolderChip name="Planning" mark={mark} onSelect={() => {}} />,
        );
        const markup = container.innerHTML;
        rerender(
            <ItemFolderChipBody
                name="Planning"
                mark={mark}
                onSelect={() => {}}
                removeLabel="Remove from Planning"
            />,
        );
        expect(container.innerHTML).toBe(markup);
    });
});
