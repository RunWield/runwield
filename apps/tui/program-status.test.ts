import { Buffer } from "node:buffer";
import { test } from "node:test";
import { assertEquals } from "../../test-support/assertions.ts";
import { createProgramStatusReporter, encodeProgramStatusReport } from "./program-status.ts";
import { withTerminalStatusEnvironment } from "./testing/terminal-status-environment.ts";

function captureReports(enabled = true) {
    const reports: string[] = [];
    const reporter = createProgramStatusReporter({ enabled, write: (sequence) => reports.push(sequence) });
    return { reporter, reports };
}

function testWithTerminal(name: string, run: () => void) {
    test(name, () => withTerminalStatusEnvironment(run));
}

testWithTerminal("reports idle, working, permission and question blocks, then the finished turn", () => {
    const { reporter, reports } = captureReports();
    reporter.reset({ agentName: "Planner" });
    reporter.setBusy(true);
    reporter.addInteraction("plan", "plan_review", "Review?");
    reporter.removeInteraction("plan");
    reporter.addInteraction("ask", "text", "Continue?");
    reporter.removeInteraction("ask");
    reporter.setBusy(false);

    assertEquals(reports, [
        "\x1b]7501;state=idle:app=runwield\x1b\\",
        "\x1b]7501;state=working:app=runwield:msg=UGxhbm5lciBpcyB3b3JraW5n\x1b\\",
        "\x1b]7501;state=blocked:app=runwield:kind=permission:msg=UmV2aWV3Pw==\x1b\\",
        "\x1b]7501;state=working:app=runwield:msg=UGxhbm5lciBpcyB3b3JraW5n\x1b\\",
        "\x1b]7501;state=blocked:app=runwield:kind=question:msg=Q29udGludWU/\x1b\\",
        "\x1b]7501;state=working:app=runwield:msg=UGxhbm5lciBpcyB3b3JraW5n\x1b\\",
        "\x1b]7501;state=done:app=runwield:msg=UGxhbm5lciBmaW5pc2hlZA==\x1b\\",
    ]);
});

testWithTerminal("repeats of the same status, kind and message do not write to the terminal", () => {
    const { reporter, reports } = captureReports();
    reporter.reset({ agentName: "Planner" });
    reporter.setBusy(true);
    reporter.setBusy(true);
    reporter.setAgentName("Planner");
    assertEquals(reports, [
        "\x1b]7501;state=idle:app=runwield\x1b\\",
        "\x1b]7501;state=working:app=runwield:msg=UGxhbm5lciBpcyB3b3JraW5n\x1b\\",
    ]);
});

testWithTerminal("answering the newest interaction shows the older pending request", () => {
    const { reporter, reports } = captureReports();
    reporter.addInteraction("older", "approval", "Older");
    reporter.addInteraction("newer", "select", "Newer");
    reporter.removeInteraction("newer");
    assertEquals(reports, [
        "\x1b]7501;state=blocked:app=runwield:kind=permission:msg=T2xkZXI=\x1b\\",
        "\x1b]7501;state=blocked:app=runwield:kind=question:msg=TmV3ZXI=\x1b\\",
        "\x1b]7501;state=blocked:app=runwield:kind=permission:msg=T2xkZXI=\x1b\\",
    ]);
});

testWithTerminal("replaces controls with spaces, trims the prompt and limits it to 200 UTF-8 characters", () => {
    const { reporter, reports } = captureReports();
    reporter.addInteraction("ask", "text", `  A\nB\tC\x1bD\x85${"🙂".repeat(195)}  `);
    const message = Buffer.from(`A B C D ${"🙂".repeat(192)}`).toString("base64");
    assertEquals(reports, [`\x1b]7501;state=blocked:app=runwield:kind=question:msg=${message}\x1b\\`]);
});

testWithTerminal("non-blocked status omits kind, and clear removes the root record", () => {
    const { reporter, reports } = captureReports();
    assertEquals(
        encodeProgramStatusReport({ state: "working", kind: "permission", msg: "Planner is working" }),
        "\x1b]7501;state=working:app=runwield:msg=UGxhbm5lciBpcyB3b3JraW5n\x1b\\",
    );
    reporter.clear();
    assertEquals(reports, ["\x1b]7501;state=clear\x1b\\"]);
});

testWithTerminal("CORE-TUI-STATUS-3: disabled reporting writes nothing, including at shutdown", () => {
    const { reporter, reports } = captureReports(false);
    reporter.reset({ agentName: "Planner" });
    reporter.setBusy(true);
    reporter.addInteraction("ask", "text", "Continue?");
    reporter.clear();
    assertEquals(reports, []);
});

testWithTerminal("turning off reporting clears the active status until reporting resumes", () => {
    const { reporter, reports } = captureReports();
    reporter.setBusy(true);
    reporter.setEnabled(false);
    reporter.setBusy(false);
    reporter.setEnabled(true);

    assertEquals(reports, [
        "\x1b]7501;state=working:app=runwield:msg=UnVuV2llbGQgaXMgd29ya2luZw==\x1b\\",
        "\x1b]7501;state=clear\x1b\\",
        "\x1b]7501;state=done:app=runwield:msg=UnVuV2llbGQgZmluaXNoZWQ=\x1b\\",
    ]);
});

for (const golden of ["WLD_GOLDEN_TUI", "WLD_GOLDEN_TUI_CHILD"] as const) {
    test(`a supplied writer receives no reports when ${golden} is set`, () =>
        withTerminalStatusEnvironment(
            () => {
                const { reporter, reports } = captureReports();
                reporter.reset();
                reporter.clear();
                assertEquals(reports, []);
            },
            { golden },
        ));
}

test("a supplied writer receives no reports when stdout is not a TTY", () =>
    withTerminalStatusEnvironment(
        () => {
            const { reporter, reports } = captureReports();
            reporter.reset();
            reporter.clear();
            assertEquals(reports, []);
        },
        { isTTY: false },
    ));

testWithTerminal("a write failure does not interrupt the TUI or prevent a retry of the same report", () => {
    const reports: string[] = [];
    let disconnected = true;
    const reporter = createProgramStatusReporter({
        enabled: true,
        write(sequence) {
            if (disconnected) throw new Error("Terminal disconnected");
            reports.push(sequence);
        },
    });
    reporter.reset({ agentName: "Planner" });
    disconnected = false;
    reporter.setBusy(false);
    assertEquals(reports, ["\x1b]7501;state=idle:app=runwield\x1b\\"]);
});
