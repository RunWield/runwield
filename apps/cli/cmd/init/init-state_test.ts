import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rename, rm, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { projects } from "@runwield/projects";
import { getCwd, getHomeDir } from "@runwield/resources/home";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { withProcessGlobalTestLock } from "../../../../test-support/process-global-lock.ts";
import {
    getProjectInitState,
    isInitDone,
    isInitOffered,
    recordInitDone,
    recordInitOffered,
    recordSnipMissingWarningShown,
    shouldShowSnipMissingWarning,
} from "./init-state.ts";

interface ProjectFixture {
    first: string;
    second: string;
}
async function withProjects(run: (fixture: ProjectFixture) => Promise<void>) {
    await withProcessGlobalTestLock(async () => {
        const hadHome = Object.hasOwn(process.env, "HOME");
        const originalHome = getHomeDir();
        const originalCwd = getCwd();
        const home = await realpath(await mkdtemp(join(tmpdir(), "init-state-contract-")));
        const first = join(home, "first");
        const second = join(home, "second");
        await mkdir(first);
        try {
            process.env.HOME = home;
            process.chdir(first);
            await run({ first, second });
        } finally {
            process.chdir(originalCwd);
            if (hadHome) process.env.HOME = originalHome;
            else delete process.env.HOME;
            await rm(home, { recursive: true, force: true });
        }
    });
}

test("CORE-INIT-4: Init follows the Project ID across paths and ignores old directory records", async () => {
    await withProjects(async ({ first, second }) => {
        const { id } = await projects.open(first);
        const legacyKey = createHash("sha256").update(first).digest("hex");
        const legacyEntry = {
            path: first,
            initOffered: true,
            initDone: true,
            offeredAt: "2025-02-01T01:00:00.000Z",
            doneAt: "2025-02-01T02:00:00.000Z",
            snipMissingWarningCount: 2,
        };
        const stateDirectory = join(getHomeDir(), ".wld");
        await mkdir(stateDirectory, { recursive: true });
        const stateFile = join(stateDirectory, "init-state.json");
        await writeFile(stateFile, JSON.stringify({ [legacyKey]: legacyEntry }));

        assertEquals(await getProjectInitState(id), undefined);
        assertEquals(await isInitOffered(id), false);
        assertEquals(await isInitDone(id), false);
        assertEquals(await shouldShowSnipMissingWarning(2), false);
        await recordInitOffered(id);
        assertEquals(await isInitOffered(id), true);
        assertEquals(await isInitDone(id), false);
        const offered = await getProjectInitState(id);
        assertEquals(typeof offered?.offeredAt, "string");
        assertEquals(offered?.doneAt, null);
        await recordInitDone(id);

        process.chdir(getHomeDir());
        await rename(first, second);
        const movedProject = await projects.open(second);
        assertEquals(movedProject.id, id);
        process.chdir(second);
        const completed = await getProjectInitState(projects.identify(second).id);
        assertEquals(completed?.offeredAt, offered?.offeredAt);
        assertEquals(typeof completed?.doneAt, "string");
        assertEquals(await isInitDone(movedProject.id), true);
        await recordInitOffered(movedProject.id);
        assertEquals(await getProjectInitState(movedProject.id), completed);
        assertEquals(await shouldShowSnipMissingWarning(2), true);

        await mkdir(first);
        const replacement = await projects.open(first);
        assertEquals(replacement.id === id, false);
        process.chdir(first);
        assertEquals(await isInitOffered(replacement.id), false);
        assertEquals(await isInitDone(replacement.id), false);
        assertEquals(await getProjectInitState(id), completed);
        assertEquals(await shouldShowSnipMissingWarning(2), false);
        assertEquals(JSON.parse(await readFile(stateFile, "utf8"))[legacyKey], legacyEntry);
    });
});

test("completing initialization also records an offer when none was previously made", async () => {
    await withProjects(async ({ first }) => {
        const { id } = await projects.open(first);
        await recordInitDone(id);
        assertEquals(await isInitOffered(id), true);
        assertEquals(await isInitDone(id), true);
        const state = await getProjectInitState(id);
        assertEquals(typeof state?.offeredAt, "string");
        assertEquals(typeof state?.doneAt, "string");
    });
});

test("missing Snip warnings stop at the limit without recording Init or affecting another directory", async () => {
    await withProjects(async ({ first }) => {
        const { id } = await projects.open(first);
        assertEquals(await shouldShowSnipMissingWarning(2), true);
        await recordSnipMissingWarningShown();
        assertEquals(await shouldShowSnipMissingWarning(2), true);
        await recordSnipMissingWarningShown();
        assertEquals(await shouldShowSnipMissingWarning(2), false);
        assertEquals(await getProjectInitState(id), undefined);
        const nested = join(first, "nested");
        await mkdir(nested);
        assertEquals(projects.identify(nested).id, id);
        process.chdir(nested);
        assertEquals(await shouldShowSnipMissingWarning(2), true);
    });
});
