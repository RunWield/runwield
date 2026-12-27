import { setCustomSetting } from "@runwield/pi-ai/settings";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, readFile as fsReadFile, rm as fsRm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { withProcessGlobalTestLock } from "./process-global-lock.ts";

export type WorkflowMetricFixtureValue =
    string | number | boolean | null | WorkflowMetricFixtureValue[] | { [key: string]: WorkflowMetricFixtureValue };

export interface WorkflowMetricFixtureRecord {
    v: 1 | 2;
    ts: string;
    category: string;
    event: string;
    agentName?: string;
    planName?: string;
    cwdHash: string;
    details?: { [key: string]: WorkflowMetricFixtureValue };
    [key: string]: WorkflowMetricFixtureValue | undefined;
}

export interface WorkflowMetricsFixture {
    homeDir: string;
    projectRoot: string;
    readMetrics(): Promise<WorkflowMetricFixtureRecord[]>;
}

export async function withWorkflowMetricsFixture(
    run: (fixture: WorkflowMetricsFixture) => Promise<void>,
): Promise<void> {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const fixtureRoot = await fsMkdtemp(join(tmpdir(), "runwield-tool-metrics-"));
        const homeDir = join(fixtureRoot, "home");
        const projectRoot = join(fixtureRoot, "project");
        await Promise.all([fsMkdir(homeDir, { recursive: true }), fsMkdir(projectRoot, { recursive: true })]);

        try {
            process.env["HOME"] = homeDir;
            await setCustomSetting("workflowMetrics", true, "project", projectRoot);
            await run({
                homeDir,
                projectRoot,
                async readMetrics() {
                    await workflowMetrics.recording.drain();
                    try {
                        const project = workflowMetrics.projects.inspect(projectRoot);
                        if (!project) return [];
                        const contents = await fsReadFile(project.journalPath, "utf8");
                        return contents
                            .trim()
                            .split("\n")
                            .filter(Boolean)
                            .map((line) => JSON.parse(line))
                            .filter((record) => !["collection_epoch", "measurement_gap"].includes(record.event));
                    } catch (error) {
                        if (
                            error instanceof Error &&
                            "code" in error &&
                            (error.code === "ENOENT" || error.code === "ENOTDIR")
                        ) {
                            return [];
                        }
                        throw error;
                    }
                },
            });
        } finally {
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await fsRm(fixtureRoot, { recursive: true }).catch(() => {});
        }
    });
}
