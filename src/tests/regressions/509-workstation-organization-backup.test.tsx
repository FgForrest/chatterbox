// @vitest-environment jsdom

import { waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { mock, mount } from "@/tests/regressions/fixtures/workstation-library";

it("uses the Organization backup view when a curator opens an Organization folder", async () => {
    window.history.replaceState({}, "", "/dashboard?folder=a");
    const mounted = mount({ canCurate: true });

    await waitFor(() =>
        expect(mock.setOrganizationBackupView).toHaveBeenLastCalledWith(true),
    );

    mounted.unmount();
    expect(mock.setOrganizationBackupView).toHaveBeenLastCalledWith(false);
});
