// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IntentLink } from "@/components/intent-link";

const mocks = vi.hoisted(() => ({
    prefetch: vi.fn(),
    link: vi.fn(),
}));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ prefetch: mocks.prefetch }),
}));
vi.mock("next/link", () => ({
    default: ({
        prefetch,
        ...props
    }: ComponentProps<"a"> & { prefetch?: boolean }) => {
        mocks.link(prefetch);
        return <a {...props} />;
    },
}));

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

describe("a link that loads ahead on intent", () => {
    it("keeps Next from loading it while it is only visible", () => {
        render(<IntentLink href="/tasks">Tasks</IntentLink>);
        expect(mocks.link).toHaveBeenCalledWith(false);
        expect(mocks.prefetch).not.toHaveBeenCalled();
    });

    it.each([
        ["pointer", "onPointerEnter", fireEvent.pointerEnter],
        ["keyboard focus", "onFocus", fireEvent.focus],
    ] as const)("loads its page on %s and keeps the caller's handler", (_, prop, act) => {
        const handler = vi.fn();
        render(
            <IntentLink href="/tasks" {...{ [prop]: handler }}>
                Tasks
            </IntentLink>,
        );
        act(screen.getByRole("link", { name: "Tasks" }));
        expect(mocks.prefetch).toHaveBeenCalledExactlyOnceWith("/tasks");
        expect(handler).toHaveBeenCalledOnce();
    });
});
