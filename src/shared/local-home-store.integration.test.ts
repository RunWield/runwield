import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { authorCheckoutPlan } from "@runwield/plans/project-plan-authoring";
import { seedPlan } from "./testing/plan-state-fixture.ts";
import { test } from "node:test";
import { deepEqual, equal } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";

import { importPlans } from "../plan-store/index.ts";
import { updateArchivedPlanFrontMatter } from "@runwield/plans/checkout-plan-writes";
import { packageFixture, tree } from "./testing/plan-package-fixture.ts";

test("ordinary catalogs ignore checkout Plans, then show only explicitly imported home documents", async () => {
    const fixture = await packageFixture();
    try {
        const directory = join(fixture.root, "docs/plans");
        const selected = join(directory, "selected.md");
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(selected, "# Selected external Plan\n");
        await fs.writeFile(join(directory, "unselected.md"), "# Not imported\n");
        const before = await tree(fixture.root);
        deepEqual(await checkoutPlanDocuments.open(fixture.root).list(), []);
        deepEqual(await checkoutPlanDocuments.open(fixture.root).resources(), []);
        equal(await checkoutPlanDocuments.open(fixture.root).load("selected"), null);
        deepEqual(await tree(fixture.root), before);
        const imported = await importPlans(fixture.root, selected);
        equal(imported.kind, "committed");
        const plans = await checkoutPlanDocuments.open(fixture.root).list();
        equal(plans.length, 1);
        equal(plans[0].name, "selected");
        equal(plans[0].attrs.status, "draft");
        equal(
            (await checkoutPlanDocuments.open(fixture.root).load("selected"))?.markdown,
            "# Selected external Plan\n",
        );
        equal(await checkoutPlanDocuments.open(fixture.root).load("unselected"), null);
        const after = await tree(fixture.root);
        // Explicit admission maintains the owned runtime ignore rule; import preserves source bytes.
        equal((await fs.readFile(join(fixture.root, ".gitignore"), "utf8")).includes(".wld/internal/"), true);
        delete after[".gitignore"];
        deepEqual(after, before);
        const catalog = await checkoutPlanDocuments.open(fixture.root).catalog();
        equal(catalog.resources.length, 1);
        equal(catalog.resources[0].planId, plans[0].attrs.planId);
    } finally {
        await fixture.cleanup();
    }
});

test("ordinary authoring creates a first canonical draft and preserves identity on revisioned edits", async () => {
    const fixture = await packageFixture();
    try {
        const result = await authorCheckoutPlan(fixture.root, {
            planName: "first",
            contextMarkdown: "# First\n",
            definition: { summary: "First Plan" },
        });
        equal(result, undefined);
        equal((await checkoutPlanDocuments.open(fixture.root).load("first"))!.path.includes("/.wld/projects/"), true);
        const first = await checkoutPlanDocuments.open(fixture.root).load("first");
        equal(first?.attrs.status, "draft");
        equal(first?.markdown, "# First\n");
        await authorCheckoutPlan(fixture.root, {
            planName: "first",
            contextMarkdown: "# Updated\n",
            definition: { summary: "Updated Plan" },
            expectedRevision: first!.revision,
        });
        const updated = await checkoutPlanDocuments.open(fixture.root).load("first");
        equal(updated?.attrs.planId, first?.attrs.planId);
        equal(updated?.markdown, "# Updated\n");
        equal(updated?.attrs.summary, "Updated Plan");
        equal((await checkoutPlanDocuments.open(fixture.root).list()).length, 1);
        equal(await fs.stat(join(fixture.root, "docs/plans")).catch(() => null), null);
    } finally {
        await fixture.cleanup();
    }
});

test("archive and restore use canonical metadata and preserve document identity without checkout copies", async () => {
    const fixture = await packageFixture();
    try {
        const { archivePlan } = await import("./testing/plan-query-fixture.ts");
        const { restoreArchivedPlan } = await import("./testing/plan-query-fixture.ts");
        await seedPlan(fixture.root, "retained", "# Keep the bytes\n");
        const first = await checkoutPlanDocuments.open(fixture.root).load("retained");
        await archivePlan(fixture.root, "retained", { force: true, reason: "Finished" });
        deepEqual(await checkoutPlanDocuments.open(fixture.root).list(), []);
        equal((await checkoutPlanDocuments.open(fixture.root).archives()).length, 1);
        equal(
            (await checkoutPlanDocuments.open(fixture.root).archived(first!.attrs.planId!))?.body,
            "# Keep the bytes\n",
        );
        await updateArchivedPlanFrontMatter(fixture.root, "retained", { summary: "Archived definition updated" });
        equal((await checkoutPlanDocuments.open(fixture.root).archived("retained"))?.body, "# Keep the bytes\n");
        equal(
            (await checkoutPlanDocuments.open(fixture.root).archived("retained"))?.attrs.summary,
            "Archived definition updated",
        );
        const { projectRetention } = await import("@runwield/plans/retention");
        const preview = await projectRetention.previewPlans(fixture.root);
        const archived = preview.ineligible.find((unit) => unit.planId === first!.attrs.planId);
        deepEqual(
            await projectRetention.confirm(fixture.root, "plans", [{ token: archived!.token!, label: "retained" }]),
            {
                deleted: [],
                skipped: ["retained"],
            },
        );
        await restoreArchivedPlan(fixture.root, "retained");
        deepEqual(await checkoutPlanDocuments.open(fixture.root).archives(), []);
        const restored = await checkoutPlanDocuments.open(fixture.root).resolve("retained");
        equal(restored.attrs.planId, first!.attrs.planId);
        equal(restored.markdown, first!.markdown);
        equal(await fs.stat(join(fixture.root, "docs/plans")).catch(() => null), null);
    } finally {
        await fixture.cleanup();
    }
});

test("mounted and ordinary checkouts share the same Project and Plan files across account homes", async () => {
    const { captureScriptProcess } = await import("../../scripts/script-process.ts");
    const { git } = await import("./git-test-fixture.ts");
    const { getHomeDir } = await import("../constants.ts");
    const home = getHomeDir();
    const fixture = await packageFixture();
    const target = await fs.realpath(await fs.mkdtemp(join(home, "mounted-plan-target-")));
    let mounted = false;
    const remoteHome = join(target, "remote-home");
    const remote = join(target, "remote-checkout");
    const remoteOnly = join(target, "remote-only");
    const mountPath = join(target, "mount");
    const detached = join(target, "detached");
    const personalRoot = join(home, ".wld");
    try {
        const origin = "https://example.invalid/mounted-plan-fixture.git";
        await git(fixture.root, ["remote", "add", "origin", origin]);
        await git(fixture.root, ["clone", fixture.root, remote]);
        await git(remote, [
            "remote",
            "set-url",
            "origin",
            "https://scoped-token@example.invalid/mounted-plan-fixture.git?token=fixture",
        ]);
        await fs.mkdir(remoteOnly);
        await fs.mkdir(remoteHome);
        await authorCheckoutPlan(fixture.root, {
            planName: "local",
            contextMarkdown: "# Laptop draft\n",
            definition: { summary: "Saved on the laptop" },
        });
        const local = await checkoutPlanDocuments.open(fixture.root).load("local");
        const projectId = fixture.identity.projectId;
        const before = JSON.parse(
            await fs.readFile(join(personalRoot, "projects", projectId, "project.wld.json"), "utf8"),
        );
        const secrets = await import("./collaboration/secrets.ts");
        const projectSecrets = await secrets.getProjectSecretStoreLocation(fixture.root);
        const credential = {
            planId: local!.attrs.planId!,
            spaceId: "fixture-space",
            serverUrl: "https://example.invalid",
            contentKey: "fixture-content",
            reviewerCapability: "fixture-reviewer",
            maintainerCapability: "fixture-maintainer",
            updatedAt: "2026-12-04T00:00:00.000Z",
        };
        const secretKey = secrets.secretRecordKey(credential.planId, credential.spaceId);
        await secrets.putSecretRecord(secrets.getGlobalSecretStoreLocation(), secretKey, credential);
        await secrets.putSecretRecord(projectSecrets, secretKey, credential);
        await fs.rename(personalRoot, mountPath);
        mounted = true;
        const source = String.raw`
            import { deepEqual, equal, notEqual, ok, rejects } from "node:assert/strict";
            import { createHash } from "node:crypto";
            import { mkdir, rename, readdir, stat } from "node:fs/promises";
            import { join } from "node:path";
            import { projects } from ${JSON.stringify(import.meta.resolve("@runwield/projects"))};
            import { configureRemotePersonalResources } from ${JSON.stringify(import.meta.resolve("@runwield/resources/personal"))};
            import { checkoutPlanAccess } from ${JSON.stringify(import.meta.resolve("@runwield/plans/checkout-access"))};
            import { checkoutPlanDocuments } from ${JSON.stringify(import.meta.resolve("@runwield/plans/checkout-plan-documents"))};
            import { openProjectPlanStore } from ${JSON.stringify(import.meta.resolve("@runwield/plans/store"))};
            import { HostedSession } from ${JSON.stringify(import.meta.resolve("@runwield/session-runtime/host"))};
            import { createPlanWrittenTool } from ${JSON.stringify(new URL("../tools/plan-written.ts", import.meta.url).href)};
            import * as secrets from ${JSON.stringify(new URL("./collaboration/secrets.ts", import.meta.url).href)};
            const config = ${JSON.stringify({
                remote,
                remoteOnly,
                remoteHome,
                mountPath,
                detached,
                home,
                projectId,
                repositoryId: fixture.identity.repositoryId,
                localPlanId: local?.attrs.planId,
                secretKey,
                credential,
                projectCredentialPath: projectSecrets.path,
            })};
            configureRemotePersonalResources({
                globalRoot: config.mountPath,
                personalOwner: { kind: "managed-remote", identity: config.home },
            });
            const pending = projects.checkout.inspect(config.remote);
            equal(pending.kind, "pending", JSON.stringify(pending));
            deepEqual(pending.candidates.map(({ projectId }) => projectId), [config.projectId]);
            equal((await checkoutPlanDocuments.open(config.remote).list()).length, 0);
            const chosen = await projects.checkout.admit(config.remote, {
                choice: { kind: "link", projectId: config.projectId, candidates: pending.candidates },
            });
            equal(chosen.kind, "existing", JSON.stringify(chosen));
            equal(chosen.identity.projectId, config.projectId);
            notEqual(chosen.identity.repositoryId, config.repositoryId);
            equal(chosen.identity.executionAccountHome, config.remoteHome);
            const store = checkoutPlanDocuments.open(config.remote);
            const original = await store.load("local");
            equal(original.attrs.planId, config.localPlanId);
            ok(original.path.startsWith(config.mountPath));
            const global = secrets.getGlobalSecretStoreLocation();
            const project = await secrets.getProjectSecretStoreLocation(config.remote);
            const existing = await secrets.getSecretRecord(global, config.secretKey);
            equal(existing.contentKey, config.credential.contentKey);
            deepEqual(await secrets.getSecretRecord(project, config.secretKey), existing);
            const captured = await secrets.captureUnshareSecretRecords(
                [project], config.credential.planId, config.credential.spaceId, config.credential.serverUrl, existing,
            );
            equal(captured[0].path, config.projectCredentialPath);
            equal((await secrets.deleteCompatibleSecretRecords(
                [project], config.credential.planId, config.credential.spaceId, config.credential.serverUrl, captured,
            )).length, 1);
            equal(await secrets.getSecretRecord(project, config.secretKey), undefined);
            await secrets.putSecretRecord(project, config.secretKey, { ...existing, updatedAt: "2026-12-05T00:00:00.000Z" });
            const saved = {
                kind: "managed-plan",
                binding: {
                    projectId: chosen.identity.projectId,
                    repositoryId: chosen.identity.repositoryId,
                    ownerId: createHash("sha256").update(config.home).digest("hex"),
                },
                planId: original.attrs.planId,
                planName: "local",
                revision: original.revision,
            };
            equal(await checkoutPlanAccess.readAdmittedDocument(config.remote, saved, "local"), original.markdown);
            await rejects(() => checkoutPlanAccess.readAdmittedDocument(config.remote, {
                ...saved, binding: { ...saved.binding, repositoryId: config.repositoryId },
            }, "local"), /does not match this Project/);
            const canonical = openProjectPlanStore(config.projectId, { admitted: chosen.identity });
            await canonical.revise(config.localPlanId, {
                contextMarkdown: "# Edited remotely\n",
                expectedRevision: original.revision,
                definition: { summary: "Edited remotely" },
            });
            const session = new HostedSession({ id: "mounted-plan-submission", cwd: config.remote });
            try {
                let reviewed = false;
                session.setInteractionAdapter({
                    requestInteraction: (request) => {
                        if (request.type === "plan_review") reviewed = true;
                        return { outcome: "canceled" };
                    },
                });
                const result = await createPlanWrittenTool({ hostedSession: session }).execute(
                    "mounted-plan-written",
                    { planName: "local", collaborationRecommendation: "pair" },
                    undefined,
                    undefined,
                    {},
                );
                equal(reviewed, true, JSON.stringify(result));
                const submitted = await store.load("local");
                equal(submitted.attrs.planId, config.localPlanId);
                equal(submitted.attrs.collaborationRecommendation, "pair");
                ok(submitted.path.startsWith(config.mountPath));
            } finally {
                session.dispose();
            }
            await canonical.create({
                planName: "remote",
                contextMarkdown: "# New remote draft\n",
                definition: { summary: "Created remotely" },
            });
            const isolated = await projects.checkout.admit(config.remoteOnly);
            equal(isolated.kind, "existing");
            const legacySecrets = join(config.mountPath, "projects", isolated.identity.projectId, "internal", "collaboration-secrets.json");
            await secrets.putSecretRecord({ owner: "global", path: legacySecrets }, config.secretKey, existing);
            const historical = await secrets.getProjectSecretStoreLocation(config.remoteOnly);
            equal(historical.path, legacySecrets);
            deepEqual(await secrets.getSecretRecord(historical, config.secretKey), existing);
            await openProjectPlanStore(isolated.identity.projectId, { admitted: isolated.identity }).create({
                planName: "remote-only",
                contextMarkdown: "# Remote-only Project\n",
                definition: { summary: "Created without a laptop checkout" },
            });
            await rejects(() => checkoutPlanAccess.readAdmittedDocument(config.remote, saved, "local"), /revision changed/);
            const remotePlan = await store.load("remote");
            const isolatedPlan = await checkoutPlanDocuments.open(config.remoteOnly).load("remote-only");
            equal((await store.list()).length, 2);
            const remoteProjectHome = join(config.remoteHome, ".wld", "projects", config.projectId);
            equal(await stat(join(remoteProjectHome, "plans")).catch(() => null), null);
            equal(await stat(join(config.remote, "docs", "plans")).catch(() => null), null);
            await rename(config.mountPath, config.detached);
            await mkdir(config.mountPath);
            await rejects(async () => await store.list(), /mounted root.*changed identity/);
            await rejects(async () => await canonical.create({
                planName: "detached", contextMarkdown: "# Refused after mount loss\n",
                definition: { summary: "Refused" },
            }), /mounted root.*changed identity/);
            deepEqual(await readdir(config.mountPath), []);
            equal(await stat(join(remoteProjectHome, "plans")).catch(() => null), null);
            console.log(JSON.stringify({
                remotePlanId: remotePlan.attrs.planId,
                isolatedId: isolated.identity.projectId,
                isolatedRepositoryId: isolated.identity.repositoryId,
                isolatedPlanId: isolatedPlan.attrs.planId,
            }));
        `;
        const result = await captureScriptProcess(process.execPath, {
            cwd: remote,
            args: ["-e", source],
            env: { HOME: remoteHome, USERPROFILE: remoteHome, WLD_TEST_SANDBOX_HOME: remoteHome },
        });
        equal(result.code, 0, new TextDecoder().decode(result.stderr));
        const ids = JSON.parse(new TextDecoder().decode(result.stdout));
        await fs.rename(detached, personalRoot);
        mounted = false;
        const reopened = checkoutPlanDocuments.open(fixture.root);
        const updated = await reopened.load("local");
        equal(updated?.attrs.planId, local?.attrs.planId);
        equal(updated?.markdown, "# Edited remotely\n");
        equal((await reopened.load("remote"))?.attrs.planId, ids.remotePlanId);
        const record = JSON.parse(
            await fs.readFile(join(personalRoot, "projects", projectId, "project.wld.json"), "utf8"),
        );
        equal(record.repositories[1].remote, origin);
        equal((await secrets.getSecretRecord(projectSecrets, secretKey))?.updatedAt, "2026-12-05T00:00:00.000Z");
        deepEqual(record.personalOwner, before.personalOwner);
        deepEqual(record.storageLocators, before.storageLocators);
        const { openProjectPlanStore } = await import("@runwield/plans/store");
        const isolated = openProjectPlanStore(ids.isolatedId);
        equal((await isolated.read(ids.isolatedPlanId)).planId, ids.isolatedPlanId);
        equal((await isolated.list()).resources[0]?.planId, ids.isolatedPlanId);
    } finally {
        if (mounted) {
            const retained = (await fs.stat(detached).catch(() => null)) ? detached : mountPath;
            await fs.rename(retained, personalRoot);
        }
        await fixture.cleanup();
        await fs.rm(target, { recursive: true, force: true });
    }
});
