import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { env, execPath } from "node:process";
import { getHomeDir } from "@runwield/resources/home";
import { projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";

const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));

export async function planCommandFixture() {
    const root = await mkdtemp(join(getHomeDir(), "cli-plans-"));
    const project = await projects.open(root);
    async function run(...args: string[]) {
        const { stdout } = await promisify(execFile)(
            execPath,
            ["--no-env-file", "--no-install", cli, "plans", ...args],
            { cwd: root, env: { ...env, HOME: getHomeDir(), WLD_TEST_SANDBOX_HOME: getHomeDir() } },
        );
        return stdout;
    }
    return { root, project, run, ...openPlanStore(project) };
}
