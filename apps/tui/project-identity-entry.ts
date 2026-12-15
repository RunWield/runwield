import { projects, ProjectChoiceRequiredError, type Project } from "@runwield/projects";
import process from "node:process";

/** Resolve a saved Project before starting work in its checkout. */
export async function admitProjectWithIdentityChoice(root: string): Promise<Project | false> {
    let choice: string | undefined;
    let expectedMatches: string[] | undefined;
    for (;;) {
        try {
            return await projects.open(root, { choice, expectedMatches });
        } catch (error) {
            if (!(error instanceof ProjectChoiceRequiredError)) throw error;
            expectedMatches = error.candidates.map((candidate) => candidate.id);
            choice = await chooseProject(error);
            if (choice === undefined) return false;
        }
    }
}
async function chooseProject(pending: ProjectChoiceRequiredError): Promise<string | undefined> {
    const [
        { Key, matchesKey, TuiAltScreen },
        { basename },
        { initRunWieldTheme },
        { PromptSelectBlock },
        { getTUI, initTUI, stopTUI },
    ] = await Promise.all([
        import("@earendil-works/pi-tui"),
        import("node:path"),
        import("@runwield/terminal-theme"),
        import("./blocks.ts"),
        import("./tui.ts"),
    ]);
    let existingTui = false;
    try {
        getTUI();
        existingTui = true;
    } catch {
        /* Startup has not opened a terminal. */
    }
    if (!existingTui && !process.stdin.isTTY) throw pending;
    initRunWieldTheme();
    const tui = initTUI();
    const previousFocus = tui instanceof TuiAltScreen ? tui.getFocusedComponent() : null;
    const block = new PromptSelectBlock(
        "This clone matches known Projects. Link it to a Project or keep it separate?",
        [
            { value: "cancel", label: "Cancel" },
            { value: "new", label: "Create a separate Project" },
            ...pending.candidates.map((candidate) => ({
                value: candidate.id,
                label: `${basename(candidate.root)} (${candidate.id})`,
            })),
        ],
    );
    let removeListener: (() => void) | undefined;
    let closed: (() => void) | undefined;
    try {
        const selected = await new Promise<string>((resolve) => {
            closed = () => resolve("cancel");
            if (!existingTui) {
                process.stdin.on("end", closed);
                process.stdin.on("close", closed);
                if (process.stdin.readableEnded || process.stdin.destroyed) resolve("cancel");
            }
            block.list.onSelect = (item) => resolve(item.value);
            block.list.onCancel = closed;
            removeListener = tui.addInputListener((data) => {
                if (matchesKey(data, Key.ctrl("c")) || matchesKey(data, Key.ctrl("d"))) {
                    resolve("cancel");
                    return { consume: true };
                }
            });
            tui.addChild(block);
            tui.setFocus(block);
            tui.requestRender();
        });
        return selected === "cancel" ? undefined : selected;
    } finally {
        if (closed) {
            process.stdin.off("end", closed);
            process.stdin.off("close", closed);
        }
        removeListener?.();
        tui.removeChild(block);
        if (!existingTui) stopTUI();
        else {
            tui.setFocus(previousFocus);
            tui.requestRender();
        }
    }
}
