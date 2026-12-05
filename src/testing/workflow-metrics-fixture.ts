import { mkdtempSync as fsMkdtempSync, rmSync as fsRmSync } from "node:fs";
import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, realpath as fsRealpath, rm as fsRm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

export {
    withWorkflowMetricsFixture,
    type WorkflowMetricFixtureRecord,
    type WorkflowMetricFixtureValue,
    type WorkflowMetricsFixture,
} from "../../test-support/workflow-metrics-fixture.ts";

export function makeToolProjectFixture(prefix: string): string {
    const projectRoot = fsMkdtempSync(join(tmpdir(), prefix));
    process.once("exit", () => {
        try {
            fsRmSync(projectRoot, { recursive: true });
        } catch {
            // The fixture may already have been removed during an interrupted test.
        }
    });
    return projectRoot;
}

/** Keep the legacy spelling below its 120-character hashed-name cutoff. */
export async function withCollidingMetricProjects(run: (roots: string[]) => Promise<void>): Promise<void> {
    const base = await fsMkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "r2-1-"));
    const root = await fsRealpath(base);
    const roots = [join(root, "a-b"), join(root, "a", "b")];
    try {
        for (const project of roots) await fsMkdir(project, { recursive: true });
        await run(roots);
    } finally {
        await fsRm(root, { recursive: true, force: true });
    }
}
