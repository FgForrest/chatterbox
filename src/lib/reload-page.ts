/** Load the whole page again. A module of its own because a test cannot replace the browser's. */
export function reloadPage(): void {
    window.location.reload();
}
