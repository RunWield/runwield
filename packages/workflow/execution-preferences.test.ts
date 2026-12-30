import { deepEqual, equal, rejects } from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getHomeDir } from "@runwield/resources/home";
import { captureForegroundProcess } from "@runwield/resources/process";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { projects } from "@runwield/projects";
import { workflowExecutionPreferences as preferences } from "@runwield/workflow/execution-preferences";

test("native preferences retain shared settings, preserve Project overrides and isolate in-place consent", async () => {
    const base = await mkdtemp(join(tmpdir(), "wld-preferences-"));
    const project = join(base, "first");
    const nested = join(project, "second");
    const personalDir = join(getHomeDir(), ".wld");
    const personalSettings = join(personalDir, "settings.json");
    const projectSettings = join(project, ".wld", "settings.json");
    const nestedSettings = join(nested, ".wld", "settings.json");
    try {
        await mkdir(personalDir, { recursive: true });
        await mkdir(join(nested, ".wld"), { recursive: true });
        await mkdir(join(project, ".wld"), { recursive: true });
        await writeFile(
            personalSettings,
            `{
            // Old settings files retain literal boolean semantics.
            "cleanupMergedWorktrees": false,
            "plans": {"autoMergeIntoTargetBranch": true, "deliveryCopies": true},
            "workRecords": {"deliveryCopies": false},
            "nonGitExecutionConsent": {"featurePlan": true, "quickFix": true},
        }`,
        );
        await writeFile(
            projectSettings,
            JSON.stringify({
                cleanupMergedWorktrees: null,
                plans: { autoMergeIntoTargetBranch: false, archiveKeepLast: 3, importDeliveryCopiesAnswer: true },
                workRecords: { retentionDays: 30 },
            }),
        );
        const snapshot = preferences.read(project);
        deepEqual(snapshot, {
            mechanicalValidation: "auto",
            cleanupMergedWorktrees: true,
            autoMergePlansIntoTargetBranch: false,
            generateManualQaChecklist: false,
            publication: { plans: true, workRecords: false, autoGenerateRecords: true },
        });
        equal(preferences.hasProjectAutoMergeOverride(project), true);
        equal(preferences.hasProjectAutoMergeOverride(nested), false);
        equal(preferences.hasNonGitConsent(project, "featurePlan"), false);
        equal(preferences.hasNonGitConsent(nested, "quickFix"), false);
        await preferences.update(project, "global", { key: "autoMergePlansIntoTargetBranch", enabled: true });
        await preferences.update(project, "project", { key: "planDeliveryCopies", enabled: false });
        await preferences.update(project, "project", { key: "workRecordDeliveryCopies", enabled: true });
        await preferences.update(project, "project", { key: "autoGenerateWorkRecords", enabled: false });
        await preferences.update(project, "project", { key: "cleanupMergedWorktrees", enabled: false });
        preferences.rememberNonGitConsent(project, "featurePlan");
        equal(preferences.hasNonGitConsent(project, "quickFix"), false);
        equal(preferences.hasNonGitConsent(nested, "featurePlan"), false);
        preferences.rememberNonGitConsent(nested, "quickFix");
        preferences.rememberNonGitConsent(project, "quickFix");
        equal(preferences.hasNonGitConsent(project, "featurePlan"), true);
        equal(preferences.hasNonGitConsent(project, "quickFix"), true);
        equal(preferences.hasNonGitConsent(nested, "featurePlan"), false);
        equal(preferences.hasNonGitConsent(nested, "quickFix"), true);
        deepEqual(JSON.parse(await readFile(nestedSettings, "utf8")), { nonGitExecutionConsent: { quickFix: true } });
        deepEqual(JSON.parse(await readFile(projectSettings, "utf8")), {
            cleanupMergedWorktrees: false,
            plans: {
                autoMergeIntoTargetBranch: false,
                archiveKeepLast: 3,
                importDeliveryCopiesAnswer: true,
                deliveryCopies: false,
            },
            workRecords: { retentionDays: 30, deliveryCopies: true, autoGenerateOnPlanCompletion: false },
            nonGitExecutionConsent: { featurePlan: true, quickFix: true },
        });
        deepEqual(preferences.read(project), {
            mechanicalValidation: "auto",
            cleanupMergedWorktrees: false,
            autoMergePlansIntoTargetBranch: false,
            generateManualQaChecklist: false,
            publication: { plans: false, workRecords: true, autoGenerateRecords: false },
        });
        deepEqual(preferences.read(nested), {
            mechanicalValidation: "auto",
            cleanupMergedWorktrees: false,
            autoMergePlansIntoTargetBranch: true,
            generateManualQaChecklist: false,
            publication: { plans: true, workRecords: false, autoGenerateRecords: true },
        });
        deepEqual(snapshot.publication, { plans: true, workRecords: false, autoGenerateRecords: true });
        const engine = require.resolve("../pi-ai/settings-manager.ts");
        equal(require.cache[engine], undefined);
    } finally {
        await rm(base, { recursive: true, force: true });
        await rm(personalSettings, { force: true });
    }
});

test("Manual QA accepts only true and inherits only when the Project key is absent", async (t) => {
    const project = await mkdtemp(join(tmpdir(), "wld-qa-preferences-"));
    const personalSettings = join(getHomeDir(), ".wld", "settings.json");
    const projectSettings = join(project, ".wld", "settings.json");
    t.after(async () => {
        await rm(project, { recursive: true, force: true });
        await rm(personalSettings, { force: true });
    });
    await mkdir(join(project, ".wld"));
    const key = "generateManualQaChecklist";
    await preferences.update(project, "global", { key, enabled: true });
    equal(preferences.read(project).generateManualQaChecklist, true);
    for (const invalid of ["true", null, 1]) {
        await writeFile(projectSettings, JSON.stringify({ [key]: invalid, codereview: "always" }));
        equal(preferences.read(project).generateManualQaChecklist, false);
    }
    await preferences.update(project, "project", { key, enabled: false });
    equal(preferences.read(project).generateManualQaChecklist, false);
    deepEqual(JSON.parse(await readFile(projectSettings, "utf8")), { [key]: false, codereview: "always" });
    await preferences.update(project, "global", { key, enabled: false });
    await preferences.update(project, "project", { key, enabled: true });
    equal(preferences.read(project).generateManualQaChecklist, true);
    deepEqual(JSON.parse(await readFile(personalSettings, "utf8")), { [key]: false });
});

test("plans in a linked checkout use the primary Project preference", async () => {
    const base = await mkdtemp(join(tmpdir(), "wld-linked-preferences-"));
    const primary = join(base, "primary");
    const linked = join(base, "linked");
    const primarySettings = join(primary, ".wld", "settings.json");
    const linkedSettings = join(linked, ".wld", "settings.json");
    const git = async (...args: string[]) => {
        const result = await captureForegroundProcess("git", { cwd: primary, args });
        equal(result.code, 0, new TextDecoder().decode(result.stderr));
    };
    try {
        await mkdir(primary);
        await git("init", "-b", "main");
        await git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "Start",
        );
        const project = await projects.open(primary);
        await git("worktree", "add", "-b", "linked", linked);
        equal((await projects.open(linked)).id, project.id);
        await mkdir(join(primary, ".wld"), { recursive: true });
        await writeFile(primarySettings, JSON.stringify({ plans: { archiveKeepLast: 4 } }));
        equal(preferences.read(linked).publication.plans, false);
        await preferences.update(project.root, "project", { key: "planDeliveryCopies", enabled: true });
        equal(preferences.read(linked).publication.plans, true);
        equal(preferences.read(primary).publication.plans, true);
        deepEqual(JSON.parse(await readFile(primarySettings, "utf8")), {
            plans: { archiveKeepLast: 4, deliveryCopies: true },
        });
        await rejects(readFile(linkedSettings, "utf8"), { code: "ENOENT" });
    } finally {
        await rm(base, { recursive: true, force: true });
    }
});

test("Mechanical Validation defaults to auto and uses full for an invalid effective mode", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "wld-mechanical-preferences-"));
    const other = await mkdtemp(join(tmpdir(), "wld-other-mechanical-preferences-"));
    t.after(() => Promise.all([rm(root, { recursive: true }), rm(other, { recursive: true })]));
    equal(preferences.read(root).mechanicalValidation, "auto");
    await setCustomSetting("mechanicalValidation", "off", "global", root);
    try {
        equal(preferences.read(other).mechanicalValidation, "off");
        await setCustomSetting("mechanicalValidation", "typo", "project", root);
        equal(preferences.read(root).mechanicalValidation, "full");
        await setCustomSetting("mechanicalValidation", "auto", "project", root);
        equal(preferences.read(root).mechanicalValidation, "auto");
        equal(preferences.read(other).mechanicalValidation, "off");
    } finally {
        await rm(join(getHomeDir(), ".wld", "settings.json"), { force: true });
    }
});
