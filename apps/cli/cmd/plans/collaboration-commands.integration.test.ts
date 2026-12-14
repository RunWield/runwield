import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { PlanningNotStartedError } from "@runwield/plans/retained-plan-location";
import { seedPlan as seedStoredPlan } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { getCwd } from "@runwield/resources/home";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
    chmod as fsChmod,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    cp as fsCp,
    rename as fsRename,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { dirname, join } from "node:path";
import { hashPlanBody, injectFrontMatter } from "@runwield/plans/format";
import { projects } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import {
    openPlanSharing,
    pullPlanForRevision,
    pushPlanRevision,
    sharePlanForReview,
} from "@runwield/plans/checkout-plan-sharing";
import { updatePlanCollaborationMetadata } from "@runwield/plans/testing/checkout-plan-mutations";
import { plans, type PlanId } from "@runwield/plans";
import type { PlanSharing, SharedPlan, UnsharePlanConfirmation } from "@runwield/plans/sharing";

import {
    create,
    packageFixture,
    read,
} from "../../../../test-support/integration/plans/testing/plan-package-fixture.ts";

import { defineCommittedGitFixture, git } from "../../../../test-support/git-test-fixture.ts";
import { listEntries } from "@runwield/project-runtime/test-fixtures";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import {
    generateBearerCapability,
    hashCapability,
    MAINTAINER_SCOPE,
    REVIEWER_SCOPE,
    createCollaborationClient,
    decryptJsonPayload,
    SYSTEM_COLLABORATION_FETCH,
    encryptJsonPayload,
    generateContentKeyString,
    importContentKey,
    normalizeEncryptedPlanPayload,
    parseCollaborationUrl,
} from "@runwield/plans/plan-server";
import { COLLABORATION_LOCK_BYPASS } from "@runwield/plans/collaboration-lock";
import {
    getGlobalSecretStoreLocation,
    getGlobalSecretStorePath,
    getProjectSecretStoreLocation,
    getProjectSecretStorePath,
    readSecretStore,
    writeSecretStore,
} from "@runwield/plans/testing/collaboration-secrets";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { getDefaultPlanServerUrl } from "@runwield/plans/collaboration-settings";
import { setDefaultPlanServerUrl } from "@runwield/plans/collaboration-settings";
import { setCustomSetting, PLAN_SERVER_URL_SETTING_KEY } from "@runwield/pi-ai/settings";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { withCollaborationServer, type CollaborationServerFixture } from "./collaboration-command-test-fixture.ts";
import { runPlansPullCommand } from "./pull.ts";
import { runPlansPushCommand } from "./push.ts";
import { runPlansShareCommand } from "./share.ts";
import { runPlansUnshareCommand, unsharePlan } from "./unshare.ts";

interface CapturedConsole {
    errors: string[];
    logs: string[];
}

async function captureConsole(run: () => Promise<void>): Promise<CapturedConsole> {
    const originalError = console.error;
    const originalLog = console.log;
    const errors: string[] = [];
    const logs: string[] = [];
    console.error = (message = "") => errors.push(String(message));
    console.log = (message = "") => logs.push(String(message));
    try {
        await run();
    } finally {
        console.error = originalError;
        console.log = originalLog;
    }
    return { errors, logs };
}

function invokePlansCli(cwd: string, args: string[]) {
    const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));
    return captureForegroundProcess(process.execPath, {
        cwd,
        args: ["--no-env-file", "--no-install", cli, "plans", ...args],
    });
}

async function seedPlan(projectRoot: string, name = "demo-plan"): Promise<void> {
    await seedStoredPlan(projectRoot, name, "# Demo Plan\n\nInitial fixture body.\n", {
        classification: "PLANNED_CHANGE",
        complexity: "LOW",
        status: "approved",
        summary: "Demo collaboration Plan",
        affectedPaths: ["src/demo.ts"],
    });
}

function findRoleUrl(logs: string[], role: "maintainer" | "reviewer"): string {
    const url = logs.find((line) => line.startsWith("http") && line.includes(`role=${role}`));
    if (!url) throw new Error(`Missing ${role} collaboration URL in command output.`);
    return url;
}

async function createLinkedCheckout(projectRoot: string, linkedRoot: string): Promise<void> {
    await git(projectRoot, ["init", "-b", "main"]);
    await git(projectRoot, ["config", "user.email", "fixture@runwield.test"]);
    await git(projectRoot, ["config", "user.name", "RunWield Fixture"]);
    await git(projectRoot, ["config", "commit.gpgsign", "false"]);
    await fsRm(join(projectRoot, ".wld", "internal"), { recursive: true }).catch(() => {});
    await git(projectRoot, ["add", "."]);
    await git(projectRoot, ["commit", "-m", "collaboration fixture"]);
    const previousCwd = getCwd();
    process.chdir(projectRoot);
    try {
        await fsRm(linkedRoot, { recursive: true });
        await git(projectRoot, ["worktree", "add", "-b", `linked-${crypto.randomUUID()}`, linkedRoot]);
    } finally {
        process.chdir(previousCwd);
    }
}

test("Plan collaboration commands reject incomplete arguments without changing stored Plans", async () => {
    await withRuntimeCommandFixture("collaboration-invalid-command-", async ({ projectRoot }) => {
        await seedPlan(projectRoot);
        const before = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
        await assertRejects(() => runPlansShareCommand([]), Error, "Missing Plan");
        await assertRejects(() => runPlansPullCommand(["one", "two"]), Error, "Unexpected pull argument");
        await assertRejects(() => runPlansPushCommand([]), Error, "Missing Plan");
        await assertRejects(() => runPlansUnshareCommand([]), Error, "Missing Plan");
        assertEquals(await checkoutPlanDocuments.open(projectRoot).load("demo-plan"), before);
        assertEquals(Object.keys((await readSecretStore(getGlobalSecretStoreLocation())).records), []);
    });
});

test("plans pull uses the maintainer link and then the saved Plan Server after the default changes", async () => {
    await withRuntimeCommandFixture("collaboration-pull-saved-server-", async (fixture) => {
        const originalRequests: string[] = [];
        let defaultRequests = 0;
        let redirect: { pathname: string; location: string } | undefined;
        await withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                await seedPlan(fixture.projectRoot);
                process.chdir(fixture.projectRoot);
                await setDefaultPlanServerUrl(serverUrl, "global");
                const shared = await captureConsole(() => runPlansShareCommand(["demo-plan"]));
                const maintainerUrl = findRoleUrl(shared.logs, "maintainer");
                const maintainer = parseCollaborationUrl(maintainerUrl);
                const key = await importContentKey(maintainer.contentKey);
                const initial = adapter.getRevision(maintainer.spaceId, 1);
                const payload = normalizeEncryptedPlanPayload(await decryptJsonPayload(initial.payloadCiphertext, key));

                await withCollaborationServer(
                    async ({ serverUrl: nextDefault }) => {
                        await setDefaultPlanServerUrl(nextDefault, "global");
                        process.chdir(fixture.alternateRoot);
                        assertEquals(getDefaultPlanServerUrl(), nextDefault);
                        const help = await invokePlansCli(fixture.alternateRoot, ["pull", "--help"]);
                        const pullUsage = new TextDecoder()
                            .decode(help.stdout)
                            .split("\n")
                            .find((line) => line.includes("plans pull <"));
                        assertEquals(help.success, true);
                        assert(pullUsage);
                        assertEquals(pullUsage.includes("--plan-server"), false);

                        const before = originalRequests.length;
                        for (const flags of [["--plan-server", nextDefault], [`--plan-server=${nextDefault}`]]) {
                            const refused = await invokePlansCli(fixture.alternateRoot, [
                                "pull",
                                maintainerUrl,
                                ...flags,
                            ]);
                            assertEquals(refused.success, false);
                            const error = new TextDecoder().decode(refused.stderr);
                            assertStringIncludes(error, "--plan-server");
                            assert(!error.includes(maintainer.bearerCapability));
                            assert(!error.includes(maintainer.contentKey));
                        }
                        assertEquals(originalRequests.length, before);
                        assertEquals(defaultRequests, 0);

                        fixture.setModelResponse("I reviewed the pulled Plan.");
                        const runtime = createSessionRuntime();
                        try {
                            const { sessionId } = await runtime.createSession({
                                cwd: fixture.alternateRoot,
                                agentName: "router",
                            });
                            const options = { sessionRuntime: runtime, sessionId };
                            await captureConsole(() =>
                                runPlansPullCommand([maintainerUrl, "--to", "imported-demo"], options),
                            );
                            const imported = await checkoutPlanDocuments
                                .open(fixture.alternateRoot)
                                .load("imported-demo");
                            assert(imported);
                            assertEquals(imported.attrs.collaborationServerUrl, serverUrl);
                            assertEquals(imported.attrs.collaborationRevision, 1);
                            const refresh = () => runPlansPullCommand(["imported-demo"], options);

                            const store = getGlobalSecretStoreLocation();
                            const savedSecrets = await readSecretStore(store);
                            const recordKey = `${imported.attrs.planId}:${maintainer.spaceId}`;
                            const savedRecord = savedSecrets.records[recordKey];
                            assert(savedRecord?.maintainerCapability);
                            const mismatchedSecrets = {
                                ...savedSecrets,
                                records: {
                                    ...savedSecrets.records,
                                    [recordKey]: { ...savedRecord, serverUrl: nextDefault },
                                },
                            };
                            await writeSecretStore(store, mismatchedSecrets);
                            const requestsBeforeMismatch = originalRequests.length;
                            try {
                                await assertRejects(refresh, Error, "local maintainer secrets are missing");
                                assertEquals(originalRequests.length, requestsBeforeMismatch);
                                assertEquals(defaultRequests, 0);
                                assertEquals(
                                    await checkoutPlanDocuments.open(fixture.alternateRoot).load("imported-demo"),
                                    imported,
                                );
                                assertEquals(await readSecretStore(store), mismatchedSecrets);
                            } finally {
                                await writeSecretStore(store, savedSecrets);
                            }

                            const body = "# Demo Plan\n\nRevised on the original Plan Server.\n";
                            adapter.appendRevision(
                                maintainer.spaceId,
                                await encryptJsonPayload({ ...payload, body }, key),
                                2,
                            );
                            const spacePath = `/api/spaces/${maintainer.spaceId}`;
                            const revisionPath = `${spacePath}/revisions/2`;
                            const paths = [spacePath, revisionPath, `${revisionPath}/comments`];
                            try {
                                for (const [index, pathname] of paths.entries()) {
                                    redirect = { pathname, location: `${nextDefault}${pathname}` };
                                    const requestsBeforeRedirect = originalRequests.length;
                                    await assertRejects(refresh, Error, "Unable to fetch remote Shared Space");
                                    assertEquals(
                                        originalRequests.slice(requestsBeforeRedirect),
                                        paths.slice(0, index + 1),
                                    );
                                    assertEquals(defaultRequests, 0);
                                    assertEquals(
                                        await checkoutPlanDocuments.open(fixture.alternateRoot).load("imported-demo"),
                                        imported,
                                    );
                                    assertEquals(await readSecretStore(store), savedSecrets);
                                }
                            } finally {
                                redirect = undefined;
                            }

                            fixture.setModelResponse("I reviewed the revised Plan.");
                            const refreshed = await captureConsole(refresh);
                            assertStringIncludes(refreshed.logs.join("\n"), "revision 2");
                            const updated = await checkoutPlanDocuments
                                .open(fixture.alternateRoot)
                                .load("imported-demo");
                            assertEquals(updated?.body, body);
                            assertEquals(updated?.attrs.collaborationServerUrl, serverUrl);
                            assertEquals(updated?.attrs.collaborationRevision, 2);
                            assertEquals(defaultRequests, 0);
                        } finally {
                            runtime.closeAllSessions();
                        }
                    },
                    (request, serve) => {
                        defaultRequests++;
                        return serve(request);
                    },
                );
            },
            (request, serve) => {
                const { pathname } = new URL(request.url);
                originalRequests.push(pathname);
                return redirect?.pathname === pathname ? Response.redirect(redirect.location) : serve(request);
            },
        );
    });
});

test("the Project sharing opener selects the server on publication and keeps the saved share", async () => {
    await withRuntimeCommandFixture("collaboration-opener-default-", async () => {
        const { packageFixture, create, read } =
            await import("../../../../test-support/integration/plans/testing/plan-package-fixture.ts");
        const fixture = await packageFixture();
        const foreign = await packageFixture();
        try {
            await create(fixture.identity);
            await create(fixture.identity, { planId: "name-collision", name: "plan-one" });
            await create(fixture.identity, { planId: "override-id", name: "share-with-override" });
            await create(fixture.identity, { planId: "latest-default-id", name: "share-with-latest-default" });
            await create(foreign.identity, { planId: "foreign-id" });
            const registry = projects.registrations.open();
            try {
                registry.register({ root: fixture.root, displayName: "Plan sharing fixture" });
                registry.register({ root: foreign.root, displayName: "Foreign Plan fixture" });
            } finally {
                registry.close();
            }
            let originalRequests = 0;
            let alternateRequests = 0;
            await withCollaborationServer(
                async ({ adapter: original, serverUrl }) => {
                    await withCollaborationServer(
                        async ({ adapter: alternate, serverUrl: alternateUrl }) => {
                            await setDefaultPlanServerUrl(alternateUrl, "global");
                            await setCustomSetting(PLAN_SERVER_URL_SETTING_KEY, serverUrl, "project", fixture.root);
                            assertEquals(getDefaultPlanServerUrl(), alternateUrl);

                            const sharing = openPlanSharing({ projectId: fixture.identity.projectId });
                            const planId = plans.identity.parse("plan-one")!;
                            for (const id of ["one", "foreign-id"]) {
                                await assertRejects(
                                    () => sharing.share(plans.identity.parse(id)!),
                                    Error,
                                    "Plan not found",
                                );
                            }
                            assertEquals(originalRequests, 0);
                            assertEquals(alternateRequests, 0);

                            const shared = await sharing.share(planId);
                            assertEquals(shared.planId, planId);
                            assertEquals(shared.serverUrl, serverUrl);
                            assertEquals(shared.revision, 1);
                            assert(shared.links);
                            assertEquals(parseCollaborationUrl(shared.links.reviewerUrl).spaceId, shared.spaceId);
                            assertEquals(
                                (await read(fixture.identity)).metadata.controller.collaborationSpaceId,
                                shared.spaceId,
                            );
                            assertEquals(alternateRequests, 0);

                            const overridden = await sharing.share(plans.identity.parse("override-id")!, {
                                serverUrl: alternateUrl + "/",
                            });
                            assertEquals(overridden.serverUrl, alternateUrl);
                            assertEquals(
                                (await read(fixture.identity, "override-id")).metadata.controller
                                    .collaborationServerUrl,
                                alternateUrl,
                            );

                            await setCustomSetting(PLAN_SERVER_URL_SETTING_KEY, alternateUrl, "project", fixture.root);
                            const latestDefault = await sharing.share(plans.identity.parse("latest-default-id")!);
                            assertEquals(latestDefault.serverUrl, alternateUrl);
                            assertEquals(
                                (await read(fixture.identity, "latest-default-id")).metadata.controller
                                    .collaborationServerUrl,
                                alternateUrl,
                            );

                            const reopened = openPlanSharing({ projectId: fixture.identity.projectId });
                            const beforeReopen = [originalRequests, alternateRequests];
                            const repeated = await reopened.share(planId);
                            assertEquals(repeated.planId, shared.planId);
                            assertEquals(repeated.serverUrl, shared.serverUrl);
                            assertEquals(repeated.spaceId, shared.spaceId);
                            assertEquals(repeated.revision, shared.revision);
                            assertEquals(repeated.links, shared.links);
                            await assertRejects(
                                () => reopened.share(planId, { serverUrl: alternateUrl }),
                                Error,
                                "different Plan Server",
                            );
                            assertEquals([originalRequests, alternateRequests], beforeReopen);

                            await assertRejects(
                                () => pullPlanForRevision({ cwd: fixture.root, target: "plan-one" }),
                                Error,
                                "Multiple Plans matched",
                            );
                            const pulled = await reopened.pull(planId);
                            assertEquals(pulled.planName, "one");
                            assertEquals(pulled.planId, planId);
                            assertEquals(pulled.serverUrl, serverUrl);
                            assertEquals(pulled.spaceId, shared.spaceId);
                            assertEquals(pulled.revision, 1);
                            assertEquals(pulled.action, "up-to-date");
                            assert(originalRequests > beforeReopen[0]);
                            assertEquals(alternateRequests, beforeReopen[1]);
                            assertEquals(
                                (await read(fixture.identity, "name-collision")).metadata.controller
                                    .collaborationSpaceId,
                                undefined,
                            );
                            for (const id of ["one", "foreign-id"]) {
                                await assertRejects(
                                    () => reopened.pull(plans.identity.parse(id)!),
                                    Error,
                                    "Plan not found",
                                );
                            }
                            const sharedSpaces = "SELECT id FROM shared_spaces";
                            assertEquals(original.database.handle.prepare(sharedSpaces).all(), [
                                { id: shared.spaceId },
                            ]);
                            assertEquals(
                                new Set(
                                    alternate.database.handle
                                        .prepare(sharedSpaces)
                                        .all()
                                        .map(({ id }) => id),
                                ),
                                new Set([overridden.spaceId, latestDefault.spaceId]),
                            );
                        },
                        (request, serve) => {
                            alternateRequests++;
                            return serve(request);
                        },
                    );
                },
                (request, serve) => {
                    originalRequests++;
                    return serve(request);
                },
            );
        } finally {
            await foreign.cleanup();
            await fixture.cleanup();
        }
    });
});

test("Project push appends the exact Plan using its saved server and maintainer credentials", async () => {
    await withRuntimeCommandFixture("collaboration-push-project-", async ({ alternateRoot }) => {
        const { packageFixture, create, read } =
            await import("../../../../test-support/integration/plans/testing/plan-package-fixture.ts");
        const fixture = await packageFixture();
        const foreign = await packageFixture();
        try {
            await create(fixture.identity);
            await create(fixture.identity, { planId: "name-collision", name: "plan-one" });
            await create(foreign.identity, { planId: "foreign-id", name: "one" });
            const registry = projects.registrations.open();
            try {
                registry.register({ root: fixture.root, displayName: "Saved push Project" });
                registry.register({ root: foreign.root, displayName: "Other push Project" });
            } finally {
                registry.close();
            }
            const requests: Request[] = [];
            let redirect: { pathname: string; to: string } | undefined;
            await withCollaborationServer(
                async ({ adapter, serverUrl }) => {
                    process.chdir(alternateRoot);
                    const sharing = openPlanSharing({ projectId: fixture.identity.projectId });
                    const planId = plans.identity.parse("plan-one")!;
                    const shared = await sharing.share(planId, { serverUrl });
                    assert(shared.links?.maintainerUrl);
                    const maintainer = parseCollaborationUrl(shared.links.maintainerUrl);
                    const spacePath = `/api/spaces/${shared.spaceId}`;
                    const appendPath = `${spacePath}/revisions`;
                    const store = getGlobalSecretStoreLocation();
                    const secrets = await readSecretStore(store);
                    const recordKey = `${planId}:${shared.spaceId}`;
                    const record = secrets.records[recordKey];
                    assert(record);
                    let otherRequests = 0;
                    await withCollaborationServer(
                        async ({ serverUrl: otherUrl }) => {
                            await setDefaultPlanServerUrl(otherUrl, "global");
                            await setCustomSetting(PLAN_SERVER_URL_SETTING_KEY, otherUrl, "project", fixture.root);

                            const afterShare = requests.length;
                            const foreignSharing = openPlanSharing({ projectId: foreign.identity.projectId });
                            await assertRejects(() => foreignSharing.push(planId), Error, "Plan not found");
                            for (const id of ["one", "foreign-id"]) {
                                await assertRejects(
                                    () => sharing.push(plans.identity.parse(id)!),
                                    Error,
                                    "Plan not found",
                                );
                            }
                            assertEquals(requests.length, afterShare);
                            const collision = await read(fixture.identity, "name-collision");
                            const original = await read(fixture.identity);
                            await assertRejects(() => sharing.push(planId), Error, "unchanged");
                            assertEquals(await read(fixture.identity), original);
                            assertEquals(adapter.getSharedSpace(shared.spaceId).latestRevision, 1);

                            const body = "# An edited Plan\n\nPublished from its bound Project.\n";
                            await fsWriteFile(join(original.path, "context.md"), body);
                            const edited = await read(fixture.identity);
                            const beforeWrongCredentials = requests.length;
                            try {
                                await writeSecretStore(store, {
                                    ...secrets,
                                    records: { ...secrets.records, [recordKey]: { ...record, serverUrl: otherUrl } },
                                });
                                await assertRejects(() => sharing.push(planId), Error);
                                assertEquals(requests.length, beforeWrongCredentials);
                            } finally {
                                await writeSecretStore(store, secrets);
                            }

                            for (const pathname of [spacePath, appendPath]) {
                                redirect = { pathname, to: `${otherUrl}${pathname}` };
                                await assertRejects(() => sharing.push(planId), Error);
                                assertEquals(otherRequests, 0);
                                assertEquals(await read(fixture.identity), edited);
                                assertEquals(adapter.getSharedSpace(shared.spaceId).latestRevision, 1);
                            }
                            redirect = undefined;

                            const beforePush = requests.length;
                            const pushed = await sharing.push(planId);
                            assertEquals(pushed, {
                                planId,
                                planName: "one",
                                serverUrl,
                                spaceId: shared.spaceId,
                                previousRevision: 1,
                                revision: 2,
                            });
                            assertEquals(
                                requests
                                    .slice(beforePush)
                                    .map((request) => [
                                        request.method,
                                        new URL(request.url).pathname,
                                        request.headers.get("Authorization") ===
                                            `Bearer ${maintainer.bearerCapability}`,
                                    ]),
                                [
                                    ["GET", spacePath, true],
                                    ["POST", appendPath, true],
                                ],
                            );
                            const revision = adapter.getRevision(shared.spaceId, 2);
                            const ciphertextKey = await importContentKey(maintainer.contentKey);
                            const published = normalizeEncryptedPlanPayload(
                                await decryptJsonPayload(revision.payloadCiphertext, ciphertextKey),
                            );
                            assertEquals(published.planId, planId);
                            assertEquals(published.body, body);
                            const synced = await read(fixture.identity);
                            assertEquals(synced.metadata.controller.collaborationRevision, 2);
                            assertEquals(synced.metadata.controller.collaborationBodyHash, await hashPlanBody(body));

                            adapter.appendRevision(shared.spaceId, revision.payloadCiphertext, 3);
                            await fsWriteFile(join(original.path, "context.md"), "# A stale local edit\n");
                            const stale = await read(fixture.identity);
                            await assertRejects(() => sharing.push(planId), Error, "before pushing");
                            assertEquals(adapter.getSharedSpace(shared.spaceId).latestRevision, 3);
                            assertEquals(await read(fixture.identity), stale);
                            assertEquals(await read(fixture.identity, "name-collision"), collision);
                            assertEquals(await readSecretStore(store), secrets);
                            assertEquals(otherRequests, 0);
                        },
                        (request, serve) => {
                            otherRequests++;
                            return serve(request);
                        },
                    );
                },
                (request, serve) => {
                    requests.push(request);
                    return redirect?.pathname === new URL(request.url).pathname
                        ? Response.redirect(redirect.to, 307)
                        : serve(request);
                },
            );
        } finally {
            await foreign.cleanup();
            await fixture.cleanup();
        }
    });
});

test("the Project sharing opener pulls and refreshes a maintainer link by the remote Plan ID", async () => {
    const { packageFixture, create, read } =
        await import("../../../../test-support/integration/plans/testing/plan-package-fixture.ts");
    const source = await packageFixture();
    const destination = await packageFixture();
    const foreign = await packageFixture();
    try {
        const planId = plans.identity.parse("plan-one")!;
        await create(source.identity);
        await create(foreign.identity);
        const foreignBefore = await read(foreign.identity);
        const registry = projects.registrations.open();
        try {
            for (const { root } of [source, destination, foreign]) {
                registry.register({ root, displayName: "Plan pull fixture" });
            }
        } finally {
            registry.close();
        }
        let sent = 0;
        let redirectTo: string | undefined;
        let unexpectedComment: ReturnType<CollaborationServerFixture["adapter"]["appendComment"]> | undefined;
        await withCollaborationServer(
            async ({ serverUrl, adapter }) => {
                const sourceSharing = openPlanSharing({ projectId: source.identity.projectId });
                const shared = await sourceSharing.share(planId, { serverUrl });
                assert(shared.links?.maintainerUrl);
                const { maintainerUrl, reviewerUrl } = shared.links;
                const maintainer = parseCollaborationUrl(maintainerUrl);
                const destinationSharing = openPlanSharing({ projectId: destination.identity.projectId });
                const foreignSharing = openPlanSharing({ projectId: foreign.identity.projectId });
                const secretStore = getGlobalSecretStoreLocation();
                const secretsBefore = await readSecretStore(secretStore);
                const secretKey = `${planId}:${shared.spaceId}`;
                const original = secretsBefore.records[secretKey];
                assert(original);
                const sentBefore = sent;
                let otherServerRequests = 0;
                await withCollaborationServer(
                    async ({ serverUrl: wrongServer }) => {
                        for (const { root } of [source, destination, foreign]) {
                            await setCustomSetting(PLAN_SERVER_URL_SETTING_KEY, wrongServer, "project", root);
                        }
                        await assertRejects(() => foreignSharing.pull(planId), Error);
                        assertEquals(sent, sentBefore);
                        assertEquals(otherServerRequests, 0);
                        const sourceBefore = await read(source.identity);
                        const { serverUrl: _serverUrl, ...legacy } = original;
                        for (const records of [
                            { [planId]: { ...legacy, spaceId: crypto.randomUUID() } },
                            { [secretKey]: { ...original, serverUrl: wrongServer } },
                        ]) {
                            try {
                                await writeSecretStore(secretStore, { ...secretsBefore, records });
                                await assertRejects(
                                    () => sourceSharing.share(planId),
                                    Error,
                                    "local reviewer secrets are missing",
                                );
                                await assertRejects(() => sourceSharing.pull(planId), Error);
                                assertEquals(sent, sentBefore);
                                assertEquals(otherServerRequests, 0);
                                assertEquals(await read(source.identity), sourceBefore);
                            } finally {
                                await writeSecretStore(secretStore, secretsBefore);
                            }
                        }
                        assertEquals(sent, sentBefore);
                        redirectTo = wrongServer;
                        try {
                            const failure = await assertRejects(
                                () => destinationSharing.pullFromLink(maintainerUrl),
                                Error,
                                "Unable to fetch remote Shared Space",
                            );
                            assert(!failure.message.includes(maintainer.bearerCapability));
                            assert(!failure.message.includes(maintainer.contentKey));
                        } finally {
                            redirectTo = undefined;
                        }
                    },
                    (request, serve) => {
                        otherServerRequests++;
                        return serve(request);
                    },
                );
                await assertRejects(() => destinationSharing.pullFromLink(reviewerUrl), Error, "maintainer");
                assertEquals(otherServerRequests, 0);
                assertEquals(sent, sentBefore + 1);
                await assertRejects(() => foreignSharing.pullFromLink(maintainerUrl), Error, "refusing to overwrite");
                assertEquals(await read(foreign.identity), foreignBefore);
                assertEquals(await readSecretStore(getGlobalSecretStoreLocation()), secretsBefore);

                const contentKey = await importContentKey(maintainer.contentKey);
                const initialRevision = adapter.getRevision(shared.spaceId, 1);
                const initialPayload = normalizeEncryptedPlanPayload(
                    await decryptJsonPayload(initialRevision.payloadCiphertext, contentKey),
                );
                const body = "# Revised Plan\n\nRemote content for the bound Project.\n";
                adapter.appendRevision(
                    shared.spaceId,
                    await encryptJsonPayload({ ...initialPayload, body }, contentKey),
                    2,
                );
                const comment = {
                    schemaVersion: 1,
                    type: "comment",
                    displayName: "Plan reviewer",
                    body: "Keep the original verification steps.",
                    createdAt: "2026-08-03T12:00:00.000Z",
                    originalText: "Remote content",
                    anchor: { blockId: "b1", startOffset: 0, endOffset: 14 },
                };
                const savedComment = adapter.appendComment(
                    shared.spaceId,
                    2,
                    await encryptJsonPayload(comment, contentKey),
                );
                const earlierComment = adapter.appendComment(
                    shared.spaceId,
                    1,
                    await encryptJsonPayload({ ...comment, body: "Feedback on the initial revision." }, contentKey),
                );
                const unreadable = adapter.appendComment(shared.spaceId, 2, "malformed review ciphertext");
                for (const outOfScope of [earlierComment, { ...savedComment, spaceId: crypto.randomUUID() }]) {
                    unexpectedComment = outOfScope;
                    await assertRejects(
                        () => destinationSharing.pullFromLink(maintainerUrl, { preferredName: "second-copy" }),
                        Error,
                        "Unable to fetch remote Shared Space",
                    );
                    assertEquals(await checkoutPlanDocuments.open(destination.root).load("second-copy"), null);
                    assertEquals(await readSecretStore(getGlobalSecretStoreLocation()), secretsBefore);
                }
                unexpectedComment = undefined;

                const imported = await destinationSharing.pullFromLink(maintainerUrl, { preferredName: "second-copy" });
                assertEquals(imported.planName, "second-copy");
                assertEquals(imported.planId, planId);
                assertEquals(imported.action, "created");
                assertEquals(imported.revision, 2);
                assertEquals(imported.spaceId, shared.spaceId);
                assertEquals(imported.serverUrl, serverUrl);
                assertEquals(imported.comments.length, 2);
                assertEquals(imported.unreadableCommentCount, 1);
                assertEquals(
                    imported.comments.find(({ id }) => id === savedComment.id),
                    {
                        id: savedComment.id,
                        readable: true,
                        resolved: false,
                        type: comment.type,
                        displayName: comment.displayName,
                        body: comment.body,
                        createdAt: comment.createdAt,
                        originalText: comment.originalText,
                        anchor: comment.anchor,
                    },
                );
                assertEquals(imported.comments.find(({ id }) => id === unreadable.id)?.readable, false);

                const loaded = await checkoutPlanDocuments.open(destination.root).load("second-copy");
                assert(loaded);
                assertEquals(loaded.body, body);
                assertEquals(loaded.attrs.planId, planId);
                assertEquals(loaded.attrs.collaborationState, "remote_canonical");
                assertEquals(loaded.attrs.collaborationRevision, 2);
                assertEquals((await read(source.identity)).metadata.controller.collaborationRevision, 1);
                const serialized = JSON.stringify(imported);
                assert(!serialized.includes(maintainer.contentKey));
                assert(!serialized.includes(maintainer.bearerCapability));
                assert(!("attrs" in imported) && !("planPath" in imported) && !("secretImported" in imported));

                const repeated = await destinationSharing.pullFromLink(maintainerUrl);
                assertEquals(repeated.planId, planId);
                assertEquals(repeated.planName, imported.planName);
                assertEquals(repeated.action, "up-to-date");
                assertEquals(repeated.comments, imported.comments);
                const currentSecrets = await readSecretStore(getGlobalSecretStoreLocation());
                await assertRejects(
                    () => destinationSharing.pullFromLink(maintainerUrl, { preferredName: "unexpected-copy" }),
                    Error,
                );
                assertEquals(await checkoutPlanDocuments.open(destination.root).load("unexpected-copy"), null);
                assertEquals(await readSecretStore(getGlobalSecretStoreLocation()), currentSecrets);
                const exactPull = await destinationSharing.pull(planId);
                assertEquals(exactPull.planName, imported.planName);
                assertEquals(exactPull.planId, planId);
                assertEquals(exactPull.revision, imported.revision);
                assertEquals(exactPull.comments, imported.comments);
                assertEquals(exactPull.unreadableCommentCount, imported.unreadableCommentCount);
            },
            (request, serve) => {
                sent++;
                if (redirectTo) return Response.redirect(redirectTo);
                if (unexpectedComment && new URL(request.url).pathname.endsWith("/revisions/2/comments"))
                    return Response.json({ comments: [unexpectedComment] });
                return serve(request);
            },
        );
    } finally {
        await foreign.cleanup();
        await destination.cleanup();
        await source.cleanup();
    }
});

test("share, push, pull, and unshare compose through real Plan, crypto, secret, runtime, and HTTP machinery", async () => {
    await withRuntimeCommandFixture(
        "runwield-plan-collaboration-",
        async ({ alternateRoot, projectRoot, setModelResponse }) => {
            await withCollaborationServer(async ({ adapter, serverUrl }) => {
                await seedPlan(projectRoot);
                setModelResponse("I reviewed the pulled fixture Plan and prepared the requested planning revision.");

                process.chdir(projectRoot);
                const sharedOutput = await captureConsole(() =>
                    runPlansShareCommand(["demo-plan", "--plan-server", serverUrl]),
                );
                const reviewerUrl = findRoleUrl(sharedOutput.logs, "reviewer");
                const maintainerUrl = findRoleUrl(sharedOutput.logs, "maintainer");
                const reviewer = parseCollaborationUrl(reviewerUrl);
                const maintainer = parseCollaborationUrl(maintainerUrl);
                assertEquals(reviewer.spaceId, maintainer.spaceId);
                await assertRejects(() => runPlansShareCommand(["demo-plan"]), Error, "already shared");

                const sharedPlan = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
                assert(sharedPlan);
                assertEquals(sharedPlan.attrs.collaborationState, "remote_canonical");
                assertEquals(sharedPlan.attrs.collaborationServerUrl, serverUrl);
                assertEquals(sharedPlan.attrs.collaborationRevision, 1);
                assertEquals(sharedPlan.body, "# Demo Plan\n\nInitial fixture body.\n");
                assertEquals(sharedPlan.markdown.includes(reviewer.contentKey), false);
                assertEquals(sharedPlan.markdown.includes(maintainer.bearerCapability), false);

                const globalSecrets = await readSecretStore(getGlobalSecretStoreLocation());
                const storedSecret = globalSecrets.records[`${sharedPlan.attrs.planId}:${reviewer.spaceId}`];
                assert(storedSecret);
                assertEquals(storedSecret.contentKey, reviewer.contentKey);
                assertEquals(storedSecret.reviewerCapability, reviewer.bearerCapability);
                assertEquals(storedSecret.maintainerCapability, maintainer.bearerCapability);

                const storedRemoteText = JSON.stringify(
                    adapter.database.handle
                        .prepare(
                            "SELECT payload_ciphertext, capability_hash FROM space_revisions CROSS JOIN space_capabilities",
                        )
                        .all(),
                );
                assertEquals(storedRemoteText.includes("Initial fixture body"), false);
                assertEquals(storedRemoteText.includes(reviewer.bearerCapability), false);
                assertEquals(storedRemoteText.includes(maintainer.bearerCapability), false);

                const pushedBody = "# Demo Plan\n\nBody edited in the fixture checkout before push.\n";
                await fsWriteFile(sharedPlan.path, injectFrontMatter(pushedBody, sharedPlan.attrs));
                const pushedOutput = await captureConsole(() => runPlansPushCommand(["demo-plan"]));
                assertStringIncludes(pushedOutput.logs.join("\n"), "revision 2");
                assertStringIncludes(pushedOutput.logs.join("\n"), "role=reviewer");
                assertEquals(pushedOutput.logs.join("\n").includes(maintainer.bearerCapability), false);
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))?.attrs.collaborationRevision,
                    2,
                );

                const reviewerClient = createCollaborationClient({
                    serverUrl,
                    bearerCapability: reviewer.bearerCapability,
                    fetch: SYSTEM_COLLABORATION_FETCH,
                });
                const commentKey = await importContentKey(reviewer.contentKey);
                const commentCiphertext = await encryptJsonPayload(
                    {
                        schemaVersion: 1,
                        type: "global_comment",
                        displayName: "Fixture Reviewer",
                        body: "Please preserve the fixture behavior.",
                        createdAt: "2026-08-03T12:00:00.000Z",
                    },
                    commentKey,
                );
                await reviewerClient.appendComment(reviewer.spaceId, 2, { ciphertext: commentCiphertext });

                process.chdir(alternateRoot);
                const runtime = createSessionRuntime();
                try {
                    const { sessionId } = await runtime.createSession({
                        cwd: alternateRoot,
                        agentName: "router",
                    });
                    const pulledOutput = await captureConsole(() =>
                        runPlansPullCommand([maintainerUrl, "--to", "pulled-demo"], {
                            sessionRuntime: runtime,
                            sessionId,
                        }),
                    );
                    assertStringIncludes(pulledOutput.logs.join("\n"), "revision 2");
                    assertStringIncludes(pulledOutput.logs.join("\n"), "Decrypted 1 comments (0 unreadable)");
                    assertStringIncludes(pulledOutput.logs.join("\n"), "Selected planning Agent");
                } finally {
                    runtime.closeAllSessions();
                }

                const pulledPlan = await checkoutPlanDocuments.open(alternateRoot).load("pulled-demo");
                assert(pulledPlan);
                assertEquals(pulledPlan.body.trimEnd(), pushedBody.trimEnd());
                assertEquals(pulledPlan.attrs.planId, sharedPlan.attrs.planId);
                assertEquals(pulledPlan.attrs.collaborationRevision, 2);

                const unsharedOutput = await captureConsole(() => runPlansUnshareCommand(["pulled-demo", "--force"]));
                assertStringIncludes(unsharedOutput.logs.join("\n"), "Cleared local collaboration lock metadata");
                const unsharedPlan = await checkoutPlanDocuments.open(alternateRoot).load("pulled-demo");
                assert(unsharedPlan);
                assertEquals(unsharedPlan.body.trimEnd(), pushedBody.trimEnd());
                assertEquals(unsharedPlan.attrs.collaborationState, undefined);
                assertEquals(Object.keys((await readSecretStore(getGlobalSecretStoreLocation())).records).length, 0);

                const deletedClient = createCollaborationClient({
                    serverUrl,
                    bearerCapability: maintainer.bearerCapability,
                    fetch: SYSTEM_COLLABORATION_FETCH,
                });
                await assertRejects(
                    () => deletedClient.getSharedSpace(maintainer.spaceId),
                    Error,
                    "Plan Server error 404",
                );
            });
        },
    );
});

test("sharing after a lost create reply keeps the original server, secret store, and capabilities across processes", async () => {
    await withRuntimeCommandFixture("runwield-share-replay-", async ({ projectRoot }) => {
        await seedPlan(projectRoot);
        const requests: string[] = [];
        await withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                const cli = new URL("./share.ts", import.meta.url).href;
                const first = await captureForegroundProcess(process.execPath, {
                    cwd: projectRoot,
                    args: [
                        "--eval",
                        `import {runPlansShareCommand} from ${JSON.stringify(cli)};
                        await runPlansShareCommand(${JSON.stringify(["demo-plan", "--plan-server", serverUrl, "--project-secrets"])});`,
                    ],
                });
                assertEquals(first.success, false);
                assertStringIncludes(new TextDecoder().decode(first.stderr), "Retry sharing this Plan");
                const original = adapter.database.handle.prepare("SELECT id FROM shared_spaces").get();
                assert(original);

                const edited = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
                assert(edited);
                const planId = plans.identity.parse(edited.attrs.planId);
                assert(planId);
                const newBody = "# Demo Plan\n\nA newer local draft.\n";
                await fsWriteFile(edited.path, newBody);
                const admitted = projects.checkout.inspect(projectRoot);
                assert(admitted.kind === "existing");
                const registry = projects.registrations.open();
                try {
                    registry.register({ root: projectRoot, displayName: "Plan share recovery" });
                } finally {
                    registry.close();
                }
                let alternateRequests = 0;
                const recovered = await withCollaborationServer(
                    async ({ serverUrl: alternate }) => {
                        await setDefaultPlanServerUrl(alternate, "global");
                        return await openPlanSharing({ projectId: admitted.identity.projectId }).share(planId);
                    },
                    (request, serve) => {
                        alternateRequests++;
                        return serve(request);
                    },
                );
                assertEquals(alternateRequests, 0);
                assertEquals(recovered.serverUrl, serverUrl);
                assertEquals(recovered.spaceId, original.id);
                assertEquals(requests.length, 2);
                assertEquals(requests[0], requests[1]);
                assert(recovered.links?.maintainerUrl);
                const maintainer = parseCollaborationUrl(recovered.links.maintainerUrl);
                await adapter.verifyCapability(recovered.spaceId, maintainer.bearerCapability, MAINTAINER_SCOPE);
                const originalRevision = adapter.getRevision(recovered.spaceId, 1);
                const plaintext = normalizeEncryptedPlanPayload(
                    await decryptJsonPayload(
                        originalRevision.payloadCiphertext,
                        await importContentKey(maintainer.contentKey),
                    ),
                );
                assertEquals(plaintext.body, edited.body);
                const key = `${recovered.planId}:${recovered.spaceId}`;
                assertEquals((await readSecretStore(getGlobalSecretStoreLocation())).records[key], undefined);
                assertEquals(
                    (await readSecretStore(await getProjectSecretStoreLocation(projectRoot))).records[key].contentKey,
                    maintainer.contentKey,
                );
                const local = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
                assertEquals(local?.body, newBody);
                assertEquals(local?.attrs.collaborationBodyHash, await hashPlanBody(edited.body));
            },
            async (request, serve) => {
                requests.push(`${request.headers.get("Idempotency-Key")} ${await request.clone().text()}`);
                const response = await serve(request);
                return requests.length === 1 ? new Response("Create reply lost", { status: 502 }) : response;
            },
        );
    });
});

test("sharing requires an upgraded Plan Server and retries the exact original attempt after upgrade", async () => {
    await withRuntimeCommandFixture("runwield-share-server-upgrade-", async ({ projectRoot }) => {
        await seedPlan(projectRoot);
        let upgraded = false;
        const writes: { path: string; requestId: string | null; body: string }[] = [];
        await withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                const share = () =>
                    sharePlanForReview({ target: "demo-plan", cwd: projectRoot, planServer: serverUrl });
                await assertRejects(share, Error, "Upgrade it and retry");
                await assertRejects(share, Error, "Upgrade it and retry");
                assertEquals(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);
                const draft = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
                assert(draft);
                assertEquals(draft.attrs.collaborationSpaceId, undefined);
                assertEquals((await readSecretStore(getGlobalSecretStoreLocation())).records, {});
                upgraded = true;

                const shared = await share();
                assertEquals(writes.length, 3);
                assertEquals(writes[0].path, "/api/spaces/replay");
                assert(writes[0].requestId);
                assertEquals(writes, [writes[0], writes[0], writes[0]]);
                assertEquals(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all().length, 1);
                const reviewer = parseCollaborationUrl(shared.reviewerUrl);
                const reviewerClient = createCollaborationClient({ ...reviewer, fetch: SYSTEM_COLLABORATION_FETCH });
                assert(await reviewerClient.getRevision(shared.spaceId, 1));
            },
            async (request, serve) => {
                const path = new URL(request.url).pathname;
                if (request.method === "POST") {
                    writes.push({
                        path,
                        requestId: request.headers.get("Idempotency-Key"),
                        body: await request.clone().text(),
                    });
                }
                if (!upgraded && path === "/api/spaces/replay") return new Response("Not found", { status: 404 });
                return serve(request);
            },
        );
    });
});

test("the share request never follows redirects to a legacy endpoint or a different server", async () => {
    await withRuntimeCommandFixture("runwield-share-redirect-", async ({ projectRoot }) => {
        await seedPlan(projectRoot);
        const replayIds: (string | null)[] = [];
        const alternateRequests: string[] = [];
        const legacyRequests: string[] = [];
        await withCollaborationServer(
            async ({ serverUrl: alternateUrl }) => {
                await withCollaborationServer(
                    async ({ adapter, serverUrl }) => {
                        const share = () =>
                            sharePlanForReview({ target: "demo-plan", cwd: projectRoot, planServer: serverUrl });
                        await assertRejects(share, Error, "Retry sharing this Plan to recover the original attempt");
                        await assertRejects(share, Error, "Retry sharing this Plan to recover the original attempt");
                        assertEquals(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);
                        await share();
                        assert(replayIds[0]);
                        assertEquals(replayIds, [replayIds[0], replayIds[0], replayIds[0]]);
                        assertEquals(legacyRequests, []);
                        assertEquals(alternateRequests, []);
                    },
                    (request, serve) => {
                        if (new URL(request.url).pathname !== "/api/spaces/replay") {
                            legacyRequests.push(request.method);
                            return serve(request);
                        }
                        replayIds.push(request.headers.get("Idempotency-Key"));
                        if (replayIds.length === 1) {
                            return new Response(null, { status: 307, headers: { Location: "/api/spaces" } });
                        }
                        if (replayIds.length === 2) return Response.redirect(alternateUrl + "/api/spaces", 308);
                        return serve(request);
                    },
                );
            },
            (request, serve) => {
                alternateRequests.push(request.method);
                return serve(request);
            },
        );
    });
});

test("sharing only retires a lost create after the server confirms the Shared Space was deleted", async () => {
    await withRuntimeCommandFixture("runwield-share-gone-", async ({ projectRoot }) => {
        await seedPlan(projectRoot);
        const ids: (string | null)[] = [];
        let proxyStatus: number | undefined;
        await withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                const share = () =>
                    sharePlanForReview({ target: "demo-plan", cwd: projectRoot, planServer: serverUrl });
                await assertRejects(share, Error, "Create reply lost");
                const original = adapter.database.handle.prepare("SELECT id FROM shared_spaces").get();
                assert(original && typeof original.id === "string");

                adapter.deleteSharedSpace(original.id);
                for (const status of [410, 413]) {
                    proxyStatus = status;
                    await assertRejects(share, Error, "Retry sharing this Plan to recover the original attempt");
                }
                proxyStatus = undefined;
                await assertRejects(share, Error, "The Shared Space from the previous share attempt was removed");
                assertEquals(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))?.attrs.collaborationSpaceId,
                    undefined,
                );
                assertEquals(ids, [ids[0], ids[0], ids[0], ids[0]]);

                const shared = await share();
                assert(shared.spaceId !== original.id);
                assert(ids[4] && ids[4] !== ids[0]);
                assertEquals(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), [
                    { id: shared.spaceId },
                ]);
            },
            async (request, serve) => {
                assertEquals(new URL(request.url).pathname, "/api/spaces/replay");
                ids.push(request.headers.get("Idempotency-Key"));
                if (proxyStatus) return new Response("Proxy refusal", { status: proxyStatus });
                const response = await serve(request);
                return ids.length === 1 ? new Response("Create reply lost", { status: 502 }) : response;
            },
        );
    });
});

test("a remembered create response is checked again before publishing local review links", async () => {
    await withRuntimeCommandFixture("runwield-share-gone-before-local-write-", async ({ projectRoot }) => {
        await seedPlan(projectRoot);
        let requests = 0;
        const storePath = getGlobalSecretStorePath();
        await withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                const share = () =>
                    sharePlanForReview({ target: "demo-plan", cwd: projectRoot, planServer: serverUrl });
                try {
                    await assertRejects(share, Error, "Retry sharing this Plan to recover the original attempt");
                } finally {
                    await fsRm(storePath, { recursive: true, force: true });
                }
                const original = adapter.database.handle.prepare("SELECT id FROM shared_spaces").get();
                assert(original && typeof original.id === "string");
                adapter.deleteSharedSpace(original.id);
                await assertRejects(share, Error, "The Shared Space from the previous share attempt was removed");
                assertEquals(requests, 2);
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))?.attrs.collaborationSpaceId,
                    undefined,
                );
                assertEquals((await readSecretStore(getGlobalSecretStoreLocation())).records, {});
            },
            async (request, serve) => {
                const response = await serve(request);
                if (++requests === 1) {
                    assert(response.ok);
                    await fsMkdir(storePath, { recursive: true });
                }
                return response;
            },
        );
    });
});

test("a definite rejection after a server upgrade allows a corrected draft to start a new share", async () => {
    await withRuntimeCommandFixture("runwield-share-rejection-", async ({ projectRoot }) => {
        await seedPlan(projectRoot);
        const requests: (string | null)[] = [];
        await withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                const share = () =>
                    sharePlanForReview({ target: "demo-plan", cwd: projectRoot, planServer: serverUrl });
                await assertRejects(share, Error, "Upgrade it and retry");
                await assertRejects(share, Error, "The Plan Server rejected the Shared Space request");
                assertEquals(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);
                const local = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
                assert(local);
                const correctedBody = "# Smaller draft\n";
                await fsWriteFile(local.path, correctedBody);
                const shared = await share();
                assertEquals(requests.length, 3);
                assert(requests[0] && requests[2]);
                assertEquals(requests[0], requests[1]);
                assert(requests[2] !== requests[0]);
                assertEquals(adapter.database.handle.prepare("SELECT id FROM shared_spaces").get()?.id, shared.spaceId);
                const reviewer = parseCollaborationUrl(shared.reviewerUrl);
                const { payloadCiphertext } = adapter.getRevision(shared.spaceId, 1);
                const published = normalizeEncryptedPlanPayload(
                    await decryptJsonPayload(payloadCiphertext, await importContentKey(reviewer.contentKey)),
                );
                assertEquals(published.body, correctedBody);
            },
            (request, serve) => {
                assertEquals(new URL(request.url).pathname, "/api/spaces/replay");
                requests.push(request.headers.get("Idempotency-Key"));
                if (requests.length === 1) return new Response("Not found", { status: 404 });
                if (requests.length === 2) return new Response("Request too large", { status: 413 });
                return serve(request);
            },
        );
    });
});

test("named pull and push use a linked checkout's migrated 0.10 capability", async () => {
    await withRuntimeCommandFixture(
        "runwield-plan-collaboration-migrated-capability-",
        async ({ alternateRoot, projectRoot, setModelResponse }) => {
            const originalSandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
            try {
                delete process.env["WLD_TEST_SANDBOX_HOME"];
                await withCollaborationServer(async ({ adapter, serverUrl }) => {
                    await withRetainedPlanFixture(projectRoot, async () => {
                        const planName = "migrated-capability";
                        const planId = crypto.randomUUID();
                        const body = "# Migrated capability\n\nContent encrypted before runtime migration.\n";
                        const contentKey = await generateContentKeyString();
                        const maintainerCapability = generateBearerCapability();
                        await seedStoredPlan(projectRoot, planName, body, {
                            planId,
                            classification: "PLANNED_CHANGE",
                            complexity: "LOW",
                            status: "approved",
                            summary: "Migrated capability",
                        });
                        await createLinkedCheckout(projectRoot, alternateRoot);
                        const linked = await projects.checkout.admit(alternateRoot);
                        assert(linked.kind === "existing");
                        const existingPlan = await checkoutPlanDocuments.open(alternateRoot).load(planName);
                        assert(existingPlan);
                        const storedBody = existingPlan.body;
                        const payloadCiphertext = await encryptJsonPayload(
                            {
                                planId,
                                title: "Migrated capability",
                                metadata: {
                                    classification: "PLANNED_CHANGE",
                                    complexity: "LOW",
                                    status: "approved",
                                    summary: "Migrated capability",
                                },
                                body: storedBody,
                            },
                            await importContentKey(contentKey),
                        );
                        const created = adapter.createSharedSpace(
                            {
                                planId,
                                payloadCiphertext,
                                capabilities: [
                                    {
                                        scope: REVIEWER_SCOPE,
                                        capabilityHash: await hashCapability(generateBearerCapability()),
                                    },
                                    {
                                        scope: MAINTAINER_SCOPE,
                                        capabilityHash: await hashCapability(maintainerCapability),
                                    },
                                ],
                            },
                            crypto.randomUUID(),
                        );
                        await updatePlanCollaborationMetadata(
                            alternateRoot,
                            planName,
                            {
                                collaborationState: "remote_canonical",
                                collaborationServerUrl: serverUrl,
                                collaborationSpaceId: created.spaceId,
                                collaborationRevision: 1,
                                collaborationBodyHash: await hashPlanBody(storedBody),
                            },
                            COLLABORATION_LOCK_BYPASS.share,
                            { body: storedBody },
                        );
                        assertEquals(
                            (await checkoutPlanDocuments.open(alternateRoot).load(planName))?.body,
                            storedBody,
                        );
                        const remoteBody =
                            "# Migrated capability\n\nRemote content encrypted before runtime migration.\n";
                        adapter.appendRevision(
                            created.spaceId,
                            await encryptJsonPayload(
                                {
                                    planId,
                                    title: "Migrated capability",
                                    metadata: {
                                        classification: "PLANNED_CHANGE",
                                        complexity: "LOW",
                                        status: "approved",
                                        summary: "Migrated capability",
                                    },
                                    body: remoteBody,
                                },
                                await importContentKey(contentKey),
                            ),
                            2,
                        );
                        await fsCp(
                            join(resolveProjectRuntimeLayout(projectRoot).primary.internalRoot, "controller"),
                            join(projectRoot, ".wld", "controller"),
                            { recursive: true },
                        );
                        await fsRm(join(projectRoot, ".wld", "internal"), { recursive: true, force: true });
                        await fsRm(join(alternateRoot, ".wld", "internal"), { recursive: true }).catch(() => {});

                        const recordKey = `${planId}:${created.spaceId}`;
                        const legacyStorePath = join(alternateRoot, ".wld", "collaboration-secrets.json");
                        const legacyStoreBytes = `${JSON.stringify(
                            {
                                schemaVersion: 1,
                                records: {
                                    [recordKey]: {
                                        planId,
                                        spaceId: created.spaceId,
                                        contentKey,
                                        maintainerCapability,
                                        updatedAt: "2026-01-01T00:00:00.000Z",
                                    },
                                },
                            },
                            null,
                            2,
                        )}\n`;
                        await fsMkdir(dirname(legacyStorePath), { recursive: true });
                        await fsWriteFile(legacyStorePath, legacyStoreBytes, { mode: 0o600 });
                        await fsChmod(legacyStorePath, 0o600).catch(() => {});
                        assertEquals(Object.keys((await readSecretStore(getGlobalSecretStoreLocation())).records), []);

                        process.chdir(alternateRoot);
                        setModelResponse("The migrated collaboration content remains valid.");
                        const runtime = createSessionRuntime();
                        try {
                            const { sessionId } = await runtime.createSession({
                                cwd: alternateRoot,
                                agentName: "router",
                            });
                            const migratedStore = await readSecretStore(
                                await getProjectSecretStoreLocation(alternateRoot),
                            );
                            assertEquals(Object.keys(migratedStore.records), [recordKey]);
                            assertEquals(
                                (await checkoutPlanDocuments.open(alternateRoot).load(planName))?.body,
                                storedBody,
                            );
                            const pulledOutput = await captureConsole(() =>
                                runPlansPullCommand([planName, "--project-secrets"], {
                                    sessionRuntime: runtime,
                                    sessionId,
                                }),
                            );
                            assertStringIncludes(pulledOutput.logs.join("\n"), "revision 2");
                        } finally {
                            runtime.closeAllSessions();
                        }
                        assertEquals(
                            (await checkoutPlanDocuments.open(alternateRoot).load(planName))?.body,
                            remoteBody,
                        );

                        const primaryStorePath =
                            resolveProjectRuntimeLayout(alternateRoot).primary.projectSecretStorePath;
                        assertEquals(await fsReadFile(primaryStorePath, "utf8"), legacyStoreBytes);
                        if (process.platform !== "win32") {
                            assertEquals(((await fsStat(primaryStorePath)).mode ?? 0) & 0o777, 0o600);
                        }
                        await assertRejects(() => fsStat(legacyStorePath));
                        assertEquals(Object.keys((await readSecretStore(getGlobalSecretStoreLocation())).records), []);

                        const pushedBody = "# Migrated capability\n\nChanged after migration.\n";
                        const pulledPlan = await checkoutPlanDocuments.open(alternateRoot).load(planName);
                        assert(pulledPlan);
                        await fsWriteFile(pulledPlan.path, injectFrontMatter(pushedBody, pulledPlan.attrs));
                        const pushedOutput = await captureConsole(() =>
                            runPlansPushCommand([planName, "--project-secrets"]),
                        );
                        assertStringIncludes(pushedOutput.logs.join("\n"), "revision 3");
                        assertEquals(adapter.getSharedSpace(created.spaceId).latestRevision, 3);
                        assertEquals(
                            adapter.database.handle
                                .prepare(
                                    "SELECT capability_hash FROM space_capabilities WHERE space_id = ? AND scope = ?",
                                )
                                .get(created.spaceId, MAINTAINER_SCOPE)?.capability_hash,
                            await hashCapability(maintainerCapability),
                        );
                        assertEquals(await fsReadFile(primaryStorePath, "utf8"), legacyStoreBytes);

                        await fsWriteFile(primaryStorePath, `${JSON.stringify({ schemaVersion: 1, records: {} })}\n`, {
                            mode: 0o600,
                        });
                        await assertRejects(
                            () => captureConsole(() => runPlansPullCommand([planName, "--project-secrets"])),
                            Error,
                            "maintainer secrets are missing",
                        );
                    });
                });
            } finally {
                if (originalSandboxHome === undefined) delete process.env["WLD_TEST_SANDBOX_HOME"];
                else process.env["WLD_TEST_SANDBOX_HOME"] = originalSandboxHome;
            }
        },
    );
});

test("project-local collaboration commands share one primary store across linked checkouts", async () => {
    await withRuntimeCommandFixture(
        "runwield-plan-collaboration-project-secrets-",
        async ({ alternateRoot, projectRoot }) => {
            const originalSandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
            try {
                delete process.env["WLD_TEST_SANDBOX_HOME"];
                await seedPlan(projectRoot, "project-secret-plan");
                await createLinkedCheckout(projectRoot, alternateRoot);
                const legacyRecord = {
                    planId: "legacy-plan",
                    spaceId: "legacy-space",
                    contentKey: "legacy-content-key",
                    maintainerCapability: "legacy-capability",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                };
                await fsMkdir(join(alternateRoot, ".wld"), { recursive: true });
                await fsWriteFile(
                    join(alternateRoot, ".wld", "collaboration-secrets.json"),
                    `${JSON.stringify({ schemaVersion: 1, records: { "legacy-plan:legacy-space": legacyRecord } })}\n`,
                );
                const globalPath = getGlobalSecretStorePath();
                await fsMkdir(dirname(globalPath), { recursive: true });
                const globalBefore = `${JSON.stringify(
                    {
                        schemaVersion: 1,
                        records: {
                            "global-plan:global-space": {
                                planId: "global-plan",
                                spaceId: "global-space",
                                contentKey: "global-key",
                                updatedAt: "2026-01-01T00:00:00.000Z",
                            },
                        },
                    },
                    null,
                    2,
                )}\n`;
                await fsWriteFile(globalPath, globalBefore);

                await withCollaborationServer(async ({ serverUrl }) => {
                    const shared = await sharePlanForReview({
                        target: "project-secret-plan",
                        cwd: alternateRoot,
                        planServer: serverUrl,
                        projectSecrets: true,
                    });
                    const maintainer = parseCollaborationUrl(shared.maintainerUrl);
                    const primaryStorePath = resolveProjectRuntimeLayout(projectRoot).primary.projectSecretStorePath;
                    assertEquals(getProjectSecretStorePath(alternateRoot), primaryStorePath);
                    const projectStore = await readSecretStore(await getProjectSecretStoreLocation(alternateRoot));
                    const recordKey = `${shared.planId}:${shared.spaceId}`;
                    assertEquals(projectStore.records[recordKey].contentKey, maintainer.contentKey);
                    assertEquals(projectStore.records["legacy-plan:legacy-space"], legacyRecord);
                    assertEquals(projectStore.records["global-plan:global-space"], undefined);
                    assertStringIncludes(await fsReadFile(join(projectRoot, ".gitignore"), "utf8"), ".wld/internal");
                    await assertRejects(() => fsStat(join(alternateRoot, ".wld", "collaboration-secrets.json")));
                    await assertRejects(() => fsStat(join(projectRoot, ".wld", "collaboration-secrets.json")));
                    await assertRejects(() =>
                        fsStat(join(alternateRoot, ".wld", "internal", "collaboration-secrets.json")),
                    );
                    assertEquals(await fsReadFile(globalPath, "utf8"), globalBefore);

                    const sharedPlan = await checkoutPlanDocuments.open(alternateRoot).load("project-secret-plan");
                    assert(sharedPlan);
                    const primaryPlan = await checkoutPlanDocuments.open(projectRoot).load("project-secret-plan");
                    assert(primaryPlan);
                    await fsWriteFile(primaryPlan.path, sharedPlan.markdown);
                    const pushedBody = "# Demo Plan\n\nEdited in primary checkout.\n";
                    await fsWriteFile(primaryPlan.path, pushedBody);
                    const pushed = await pushPlanRevision({
                        target: "project-secret-plan",
                        cwd: projectRoot,
                        projectSecrets: true,
                    });
                    assertEquals(pushed.revision, 2);

                    const primaryAfterPush = await checkoutPlanDocuments.open(projectRoot).load("project-secret-plan");
                    assert(primaryAfterPush);
                    await updatePlanCollaborationMetadata(
                        alternateRoot,
                        "project-secret-plan",
                        { ...primaryAfterPush.attrs, collaborationRevision: 1 },
                        COLLABORATION_LOCK_BYPASS.pull,
                        { body: primaryAfterPush.body },
                    );
                    const pulledByName = await pullPlanForRevision({
                        target: "project-secret-plan",
                        cwd: alternateRoot,
                        projectSecrets: true,
                    });
                    assertEquals(pulledByName.revision, 2);
                    const linkedPulledPlan = await checkoutPlanDocuments
                        .open(alternateRoot)
                        .load("project-secret-plan");
                    assert(linkedPulledPlan);
                    assertEquals(linkedPulledPlan.body.trimEnd(), pushedBody.trimEnd());
                    assertEquals(linkedPulledPlan.attrs.collaborationRevision, 2);

                    await fsWriteFile(
                        primaryStorePath,
                        `${JSON.stringify(
                            {
                                schemaVersion: 1,
                                records: {
                                    ...projectStore.records,
                                    "other-plan:other-space": {
                                        ...projectStore.records[recordKey],
                                        planId: "other-plan",
                                        spaceId: "other-space",
                                    },
                                },
                            },
                            null,
                            2,
                        )}\n`,
                    );
                    const result = await unsharePlan({
                        target: "project-secret-plan",
                        cwd: projectRoot,
                        projectSecrets: true,
                        force: true,
                    });
                    assertEquals(result.deletedSecretCount, 1);
                    const afterUnshare = await readSecretStore(await getProjectSecretStoreLocation(projectRoot));
                    assertEquals(afterUnshare.records[recordKey], undefined);
                    assertEquals(afterUnshare.records["other-plan:other-space"]?.planId, "other-plan");
                    assertEquals(await fsReadFile(globalPath, "utf8"), globalBefore);
                });
            } finally {
                if (originalSandboxHome === undefined) delete process.env["WLD_TEST_SANDBOX_HOME"];
                else process.env["WLD_TEST_SANDBOX_HOME"] = originalSandboxHome;
            }
        },
    );
});

test("project maintainer URL import writes only the fresh primary store and keeps the Plan selected-local", async () => {
    await withRuntimeCommandFixture("runwield-plan-collaboration-project-url-", async ({ projectRoot }) => {
        const originalSandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
        const freshPrimary = await fsMkdtemp(join(tmpdir(), "runwield-url-import-primary-"));
        const freshLinked = await fsMkdtemp(join(tmpdir(), "runwield-url-import-linked-"));
        try {
            delete process.env["WLD_TEST_SANDBOX_HOME"];
            await seedPlan(projectRoot, "source-url-plan");
            await withCollaborationServer(async ({ serverUrl }) => {
                const shared = await sharePlanForReview({
                    target: "source-url-plan",
                    cwd: projectRoot,
                    planServer: serverUrl,
                    projectSecrets: true,
                });
                await fsWriteFile(join(freshPrimary, "README.md"), "# Fresh project\n");
                await createLinkedCheckout(freshPrimary, freshLinked);

                const pulled = await pullPlanForRevision({
                    target: shared.maintainerUrl,
                    cwd: freshLinked,
                    projectSecrets: true,
                    to: "imported-url-plan",
                });

                const importedPlan = await checkoutPlanDocuments.open(freshLinked).load("imported-url-plan");
                assert(importedPlan);
                assertEquals(
                    (await checkoutPlanDocuments.open(freshPrimary).load("imported-url-plan"))?.path,
                    importedPlan.path,
                );
                assertEquals(pulled.secretImported, true);
                const freshStorePath = resolveProjectRuntimeLayout(freshPrimary).primary.projectSecretStorePath;
                assertEquals(getProjectSecretStorePath(freshLinked), freshStorePath);
                const maintainer = parseCollaborationUrl(shared.maintainerUrl);
                assertEquals(
                    (await readSecretStore(await getProjectSecretStoreLocation(freshLinked))).records[
                        `${shared.planId}:${shared.spaceId}`
                    ].maintainerCapability,
                    maintainer.bearerCapability,
                );
                assertEquals(Object.keys((await readSecretStore(getGlobalSecretStoreLocation())).records).length, 0);
                await assertRejects(() => fsStat(join(freshLinked, ".wld", "collaboration-secrets.json")));
                await assertRejects(() => fsStat(join(freshLinked, ".wld", "internal", "collaboration-secrets.json")));
            });
        } finally {
            if (originalSandboxHome === undefined) delete process.env["WLD_TEST_SANDBOX_HOME"];
            else process.env["WLD_TEST_SANDBOX_HOME"] = originalSandboxHome;
            await fsRm(freshLinked, { recursive: true }).catch(() => {});
            await fsRm(freshPrimary, { recursive: true }).catch(() => {});
        }
    });
});

test("project share does not write local secrets when primary ignore protection fails", async () => {
    await withRuntimeCommandFixture(
        "runwield-plan-collaboration-ignore-failure-",
        async ({ alternateRoot, projectRoot }) => {
            const originalSandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
            try {
                delete process.env["WLD_TEST_SANDBOX_HOME"];
                await seedPlan(projectRoot, "ignore-failure-plan");
                await createLinkedCheckout(projectRoot, alternateRoot);
                await fsRm(join(projectRoot, ".gitignore")).catch(() => {});
                await fsMkdir(join(projectRoot, ".gitignore"));
                await withCollaborationServer(async ({ serverUrl }) => {
                    await assertRejects(() =>
                        sharePlanForReview({
                            target: "ignore-failure-plan",
                            cwd: alternateRoot,
                            planServer: serverUrl,
                            projectSecrets: true,
                        }),
                    );
                    await assertRejects(() =>
                        fsStat(resolveProjectRuntimeLayout(alternateRoot).primary.projectSecretStorePath),
                    );
                });
            } finally {
                if (originalSandboxHome === undefined) delete process.env["WLD_TEST_SANDBOX_HOME"];
                else process.env["WLD_TEST_SANDBOX_HOME"] = originalSandboxHome;
            }
        },
    );
});

test("real collaboration guards reject unsafe operations without replacing their machinery", async () => {
    await withRuntimeCommandFixture("runwield-plan-collaboration-guards-", async ({ alternateRoot, projectRoot }) => {
        await withCollaborationServer(async ({ serverUrl }) => {
            await seedPlan(projectRoot, "guarded");
            const shared = await sharePlanForReview({ target: "guarded", cwd: projectRoot, planServer: serverUrl });

            await assertRejects(
                () => pushPlanRevision({ target: "guarded", cwd: projectRoot }),
                Error,
                "duplicate no-op revision",
            );
            await assertRejects(
                () => pullPlanForRevision({ target: shared.reviewerUrl, cwd: alternateRoot }),
                Error,
                "requires a maintainer URL",
            );
            await assertRejects(
                () =>
                    unsharePlan({
                        target: "guarded",
                        cwd: projectRoot,
                        planServer: "https://other.example",
                        force: true,
                    }),
                Error,
                "does not match",
            );

            await unsharePlan({ target: "guarded", cwd: projectRoot, force: true });
            await seedStoredPlan(projectRoot, "archived/old", "# Archived fixture", { status: "verified" });
            await assertRejects(
                () => sharePlanForReview({ target: "archived/old", cwd: projectRoot, planServer: serverUrl }),
                Error,
                "Cannot share archived Plans",
            );
        });
    });
});

test("push observes real remote revision and lifecycle conflicts", async () => {
    await withRuntimeCommandFixture("runwield-plan-collaboration-remote-guards-", async ({ projectRoot }) => {
        await withCollaborationServer(async ({ serverUrl }) => {
            await seedPlan(projectRoot, "stale-remote");
            await seedPlan(projectRoot, "closed-remote");
            const stale = await sharePlanForReview({ target: "stale-remote", cwd: projectRoot, planServer: serverUrl });
            const closed = await sharePlanForReview({
                target: "closed-remote",
                cwd: projectRoot,
                planServer: serverUrl,
            });
            const staleMaintainer = parseCollaborationUrl(stale.maintainerUrl);
            const closedMaintainer = parseCollaborationUrl(closed.maintainerUrl);
            const staleClient = createCollaborationClient({
                serverUrl,
                bearerCapability: staleMaintainer.bearerCapability,
                fetch: SYSTEM_COLLABORATION_FETCH,
            });
            const closedClient = createCollaborationClient({
                serverUrl,
                bearerCapability: closedMaintainer.bearerCapability,
                fetch: SYSTEM_COLLABORATION_FETCH,
            });
            await staleClient.appendRevision(stale.spaceId, {
                payloadCiphertext: "opaque-fixture-revision",
                expectedRevision: 2,
            });
            await closedClient.updateSharedSpaceLifecycle(closed.spaceId, { action: "close" });

            await assertRejects(
                () => pushPlanRevision({ target: "stale-remote", cwd: projectRoot }),
                Error,
                "Run `wld plans pull` before pushing",
            );
            await assertRejects(() => pushPlanRevision({ target: "closed-remote", cwd: projectRoot }), Error, "closed");

            await unsharePlan({ target: "stale-remote", cwd: projectRoot, force: true });
            await unsharePlan({ target: "closed-remote", cwd: projectRoot, force: true });
        });
    });
});

test("declining the real unshare prompt preserves remote and local state", async () => {
    await withRuntimeCommandFixture("runwield-plan-collaboration-confirm-", async ({ projectRoot }) => {
        await withCollaborationServer(async ({ serverUrl }) => {
            await seedPlan(projectRoot, "keep-shared");
            const shared = await sharePlanForReview({ target: "keep-shared", cwd: projectRoot, planServer: serverUrl });
            const maintainer = parseCollaborationUrl(shared.maintainerUrl);
            const client = createCollaborationClient({
                serverUrl,
                bearerCapability: maintainer.bearerCapability,
                fetch: SYSTEM_COLLABORATION_FETCH,
            });
            const previousPrompt = globalThis.prompt;
            globalThis.prompt = () => "no";
            try {
                await assertRejects(
                    () => unsharePlan({ target: "keep-shared", cwd: projectRoot }),
                    Error,
                    "Unshare cancelled",
                );
            } finally {
                globalThis.prompt = previousPrompt;
            }

            await client.getSharedSpace(shared.spaceId);
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("keep-shared"))?.attrs.collaborationState,
                "remote_canonical",
            );
            assert(Object.keys((await readSecretStore(getGlobalSecretStoreLocation())).records).length > 0);
            await unsharePlan({ target: "keep-shared", cwd: projectRoot, force: true });
        });
    });
});

interface ProjectUnshareFixture extends CollaborationServerFixture {
    project: Awaited<ReturnType<typeof packageFixture>>;
    sharing: PlanSharing;
    planId: PlanId;
}

async function withProjectUnshareFixture(
    run: (fixture: ProjectUnshareFixture) => Promise<void>,
    handle?: Parameters<typeof withCollaborationServer>[1],
): Promise<void> {
    await withRuntimeCommandFixture("project-unshare-", async () => {
        const project = await packageFixture();
        try {
            await create(project.identity);
            await create(project.identity, { name: "plan-one", planId: "name-collision" });
            const registry = projects.registrations.open();
            try {
                registry.register({ root: project.root, displayName: "Plan unshare fixture" });
            } finally {
                registry.close();
            }
            const planId = plans.identity.parse("plan-one")!;
            const sharing = openPlanSharing({ projectId: project.identity.projectId });
            await withCollaborationServer((server) => run({ ...server, project, sharing, planId }), handle);
        } finally {
            await project.cleanup();
        }
    });
}

test("Project unshare confirms the exact saved binding and removes it only after approval", async () => {
    let deleteRequests = 0;
    await withProjectUnshareFixture(
        async ({ adapter, serverUrl, project, sharing, planId }) => {
            await withCollaborationServer(async ({ serverUrl: alternateUrl }) => {
                const shared = await sharing.share(planId, { serverUrl });
                const otherId = plans.identity.parse("name-collision")!;
                const other = await sharing.share(otherId, { serverUrl: alternateUrl });
                await setDefaultPlanServerUrl(alternateUrl);
                const expected = {
                    planId,
                    planName: "one",
                    serverUrl,
                    spaceId: shared.spaceId,
                    revision: 1,
                    status: "open",
                    alreadyDeleted: false,
                };
                const secretStore = getGlobalSecretStoreLocation();
                const savedSecrets = await readSecretStore(secretStore);
                const key = `${planId}:${shared.spaceId}`;
                assert(savedSecrets.records[key]?.maintainerCapability);
                const before = await read(project.identity);
                await assertRejects(
                    () =>
                        sharing.unshare(plans.identity.parse("one")!, {
                            confirm() {
                                throw new Error("A Plan name reached the confirmation callback.");
                            },
                        }),
                    Error,
                    "Plan not found",
                );
                let confirmations = 0;
                const cancelled = await sharing.unshare(planId, {
                    confirm(details) {
                        assertEquals(details, expected);
                        assertEquals(adapter.getSharedSpace(shared.spaceId).latestRevision, 1);
                        assertEquals(deleteRequests, 0);
                        confirmations++;
                        return Promise.resolve(false);
                    },
                });
                assertEquals(cancelled, { action: "cancelled", planId });
                assertEquals(confirmations, 1);
                assertEquals(await read(project.identity), before);
                assertEquals(await readSecretStore(secretStore), savedSecrets);
                assertEquals(deleteRequests, 0);

                const removed = await sharing.unshare(planId, {
                    confirm(details) {
                        assertEquals(details, expected);
                        assertEquals(deleteRequests, 0);
                        confirmations++;
                        return true;
                    },
                });
                assertEquals(removed, {
                    action: "removed",
                    planId,
                    planName: "one",
                    serverUrl,
                    spaceId: shared.spaceId,
                    revision: 1,
                    alreadyDeleted: false,
                });
                assertEquals(confirmations, 2);
                assertEquals(deleteRequests, 1);
                assertEquals(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);
                const after = await read(project.identity);
                assertEquals(after.metadata.controller.collaborationState, undefined);
                assertEquals(after.documents, before.documents);
                const { records } = await readSecretStore(secretStore);
                assertEquals(records[key], undefined);
                const otherKey = `${otherId}:${other.spaceId}`;
                assertEquals(records[otherKey], savedSecrets.records[otherKey]);
                assertEquals(
                    (await read(project.identity, otherId)).metadata.controller.collaborationSpaceId,
                    other.spaceId,
                );
            });
        },
        (request, serve) => {
            if (new URL(request.url).pathname.endsWith("/lifecycle")) deleteRequests++;
            return serve(request);
        },
    );
});

for (const change of ["revision during confirmation", "status during confirmation", "revision at deletion"] as const) {
    test(`Project unshare preserves the share when the remote ${change} changes`, async () => {
        let advanceRevision: () => void;
        await withProjectUnshareFixture(
            async ({ adapter, serverUrl, project, sharing, planId }) => {
                const shared = await sharing.share(planId, { serverUrl });
                advanceRevision = () => {
                    const revision = adapter.getRevision(shared.spaceId, 1);
                    adapter.appendRevision(shared.spaceId, revision.payloadCiphertext, 2);
                };
                const before = await read(project.identity);
                const secretStore = getGlobalSecretStoreLocation();
                const savedSecrets = await readSecretStore(secretStore);
                let confirmations = 0;
                await assertRejects(
                    () =>
                        sharing.unshare(planId, {
                            confirm() {
                                confirmations++;
                                if (change === "revision during confirmation") advanceRevision();
                                if (change === "status during confirmation") adapter.closeSharedSpace(shared.spaceId);
                                return true;
                            },
                        }),
                    Error,
                    "changed after unshare confirmation",
                );
                assertEquals(confirmations, 1);
                const remote = adapter.getSharedSpace(shared.spaceId);
                assertEquals(remote.latestRevision, change === "status during confirmation" ? 1 : 2);
                assertEquals(remote.status, change === "status during confirmation" ? "closed" : "open");
                assertEquals(await read(project.identity), before);
                assertEquals(await readSecretStore(secretStore), savedSecrets);
            },
            (request, serve) => {
                if (change === "revision at deletion" && new URL(request.url).pathname.endsWith("/lifecycle"))
                    advanceRevision();
                return serve(request);
            },
        );
    });
}

test("Project unshare approval cannot remove a replacement share created while confirmation is open", async () => {
    await withProjectUnshareFixture(async ({ adapter, serverUrl, project, sharing, planId }) => {
        const original = await sharing.share(planId, { serverUrl });
        let replacement: SharedPlan | undefined;
        await assertRejects(
            () =>
                sharing.unshare(planId, {
                    async confirm(details) {
                        assertEquals(details.spaceId, original.spaceId);
                        const cleanup = await sharing.unshare(planId, { confirm: () => true });
                        assertEquals(cleanup.action, "removed");
                        replacement = await sharing.share(planId, { serverUrl });
                        return true;
                    },
                }),
            Error,
            "changed after unshare confirmation",
        );
        assert(replacement);
        assert(replacement.spaceId !== original.spaceId);
        assertEquals(adapter.getSharedSpace(replacement.spaceId).latestRevision, 1);
        assertEquals((await read(project.identity)).metadata.controller.collaborationSpaceId, replacement.spaceId);
        const { records } = await readSecretStore(getGlobalSecretStoreLocation());
        assert(records[`${planId}:${replacement.spaceId}`]?.maintainerCapability);
        assertEquals(records[`${planId}:${original.spaceId}`], undefined);
    });
});

test("Project unshare distinguishes a delete-time 404 from ambiguous failure and reconfirms cleanup", async () => {
    let deleteFailure: 404 | 502 = 502;
    let deleteRequests = 0;
    let eraseSpace: () => void;
    await withProjectUnshareFixture(
        async ({ adapter, serverUrl, project, sharing, planId }) => {
            const { spaceId } = await sharing.share(planId, { serverUrl });
            eraseSpace = () => adapter.deleteSharedSpace(spaceId);
            const before = await read(project.identity);
            const secretStore = getGlobalSecretStoreLocation();
            const savedSecrets = await readSecretStore(secretStore);
            const confirmations: UnsharePlanConfirmation[] = [];
            await assertRejects(
                () =>
                    sharing.unshare(planId, {
                        confirm(details) {
                            confirmations.push(details);
                            return true;
                        },
                    }),
                Error,
                "ambiguous",
            );
            assertEquals(
                confirmations.map(({ alreadyDeleted }) => alreadyDeleted),
                [false],
            );
            assertEquals(deleteRequests, 1);
            assertEquals(adapter.getSharedSpace(spaceId).latestRevision, 1);
            assertEquals(await read(project.identity), before);
            assertEquals(await readSecretStore(secretStore), savedSecrets);

            deleteFailure = 404;
            confirmations.length = 0;
            const declined = await sharing.unshare(planId, {
                confirm(details) {
                    confirmations.push(details);
                    return !details.alreadyDeleted;
                },
            });
            assertEquals(declined, { action: "cancelled", planId });
            assertEquals(
                confirmations.map(({ alreadyDeleted }) => alreadyDeleted),
                [false, true],
            );
            assertEquals(deleteRequests, 2);
            assertEquals(await read(project.identity), before);
            assertEquals(await readSecretStore(secretStore), savedSecrets);

            const cleanedUp = await sharing.unshare(planId, {
                confirm(details) {
                    assertEquals(details, {
                        planId,
                        planName: "one",
                        serverUrl,
                        spaceId,
                        revision: 1,
                        status: "deleted",
                        alreadyDeleted: true,
                    });
                    return true;
                },
            });
            assertEquals(cleanedUp.action, "removed");
            assert(cleanedUp.action === "removed" && cleanedUp.alreadyDeleted);
            assertEquals(deleteRequests, 2);
            assertEquals((await read(project.identity)).metadata.controller.collaborationState, undefined);
            assertEquals((await readSecretStore(secretStore)).records[`${planId}:${spaceId}`], undefined);
        },
        (request, serve) => {
            if (!new URL(request.url).pathname.endsWith("/lifecycle")) return serve(request);
            deleteRequests++;
            if (deleteFailure === 404) eraseSpace();
            return new Response("Shared Space has been deleted", { status: deleteFailure });
        },
    );
});

test("Project unshare resumes local cleanup after the server accepted deletion", async () => {
    let requests = 0;
    await withProjectUnshareFixture(
        async ({ adapter, serverUrl, project, sharing, planId }) => {
            const { spaceId } = await sharing.share(planId, { serverUrl });
            const secretStore = getGlobalSecretStorePath();
            const hiddenStore = `${secretStore}.held`;
            const before = await read(project.identity);
            let confirmations = 0;
            try {
                await assertRejects(
                    () =>
                        sharing.unshare(planId, {
                            confirm() {
                                confirmations++;
                                return true;
                            },
                        }),
                    Error,
                    "local collaboration secret cleanup failed",
                );
                assertEquals(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);
                assertEquals(await read(project.identity), before);
            } finally {
                if ((await fsStat(secretStore)).isDirectory()) {
                    await fsRm(secretStore, { recursive: true });
                    await fsRename(hiddenStore, secretStore);
                }
            }
            const requestsAfterDelete = requests;
            const removed = await sharing.unshare(planId, {
                confirm() {
                    throw new Error("The owner already recorded this approval and deletion.");
                },
            });
            assertEquals(removed, {
                action: "removed",
                planId,
                planName: "one",
                serverUrl,
                spaceId,
                revision: 1,
                alreadyDeleted: false,
            });
            assertEquals(confirmations, 1);
            assertEquals(requests, requestsAfterDelete);
            const saved = await read(project.identity);
            assertEquals(saved.metadata.controller.collaborationState, undefined);
            assertEquals(saved.documents, before.documents);
            assertEquals(
                (await readSecretStore(getGlobalSecretStoreLocation())).records[`${planId}:${spaceId}`],
                undefined,
            );
        },
        async (request, serve) => {
            requests++;
            const response = await serve(request);
            if (response.ok && new URL(request.url).pathname.endsWith("/lifecycle")) {
                const secretStore = getGlobalSecretStorePath();
                await fsRename(secretStore, `${secretStore}.held`);
                await fsMkdir(secretStore);
            }
            return response;
        },
    );
});

test("unshare verifies the saved Plan Server and preserves state when either remote request redirects", async () => {
    await withRuntimeCommandFixture("runwield-unshare-saved-server-", async ({ projectRoot }) => {
        let otherRequests = 0;
        const otherServer = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch() {
                otherRequests++;
                return new Response(null, { status: 404 });
            },
        });
        const otherUrl = otherServer.url.origin;
        let redirectMethod: "GET" | "POST" | undefined;
        const methods: string[] = [];
        try {
            await withCollaborationServer(
                async ({ adapter, serverUrl }) => {
                    await seedPlan(projectRoot);
                    process.chdir(projectRoot);
                    const shared = await sharePlanForReview({
                        target: "demo-plan",
                        cwd: projectRoot,
                        planServer: serverUrl,
                    });
                    const help = await invokePlansCli(projectRoot, ["unshare", "--help"]);
                    assertEquals(help.success, true);
                    const usage = new TextDecoder()
                        .decode(help.stdout)
                        .split("\n")
                        .find((line) => line.includes("plans unshare <"));
                    assert(usage);
                    assertEquals(usage.includes("--plan-server"), false);

                    const planBefore = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
                    const store = getGlobalSecretStoreLocation();
                    const secretsBefore = await readSecretStore(store);
                    const key = `${shared.planId}:${shared.spaceId}`;
                    const credential = secretsBefore.records[key];
                    assert(credential?.maintainerCapability);
                    const command = ["demo-plan", "--force"];
                    methods.length = 0;
                    await assertRejects(
                        () => runPlansUnshareCommand([...command, "--plan-server", otherUrl]),
                        Error,
                        "does not match",
                    );
                    await assertRejects(() => runPlansUnshareCommand([...command, "--plan-server="]), Error);
                    assertEquals(methods, []);
                    assertEquals(await readSecretStore(store), secretsBefore);

                    const misplacedSecrets = {
                        ...secretsBefore,
                        records: { ...secretsBefore.records, [key]: { ...credential, serverUrl: otherUrl } },
                    };
                    await writeSecretStore(store, misplacedSecrets);
                    await assertRejects(() => runPlansUnshareCommand(command), Error);
                    assertEquals(methods, []);
                    assertEquals(otherRequests, 0);
                    assertEquals(await checkoutPlanDocuments.open(projectRoot).load("demo-plan"), planBefore);
                    assertEquals(await readSecretStore(store), misplacedSecrets);
                    await writeSecretStore(store, secretsBefore);

                    for (const method of ["GET", "POST"] as const) {
                        methods.length = 0;
                        redirectMethod = method;
                        const failure = await assertRejects(() => runPlansUnshareCommand(command), Error);
                        assert(!failure.message.includes(credential.contentKey));
                        assert(!failure.message.includes(credential.maintainerCapability));
                        assertEquals(methods, method === "GET" ? ["GET"] : ["GET", "POST"]);
                        assertEquals(otherRequests, 0);
                        assertEquals(await checkoutPlanDocuments.open(projectRoot).load("demo-plan"), planBefore);
                        assertEquals(await readSecretStore(store), secretsBefore);
                        assertEquals(adapter.getSharedSpace(shared.spaceId).latestRevision, 1);
                    }

                    methods.length = 0;
                    redirectMethod = undefined;
                    const output = await captureConsole(() =>
                        runPlansUnshareCommand([...command, `--plan-server=${serverUrl}/`]),
                    );
                    assertStringIncludes(output.logs.join("\n"), "Cleared local collaboration lock metadata");
                    assertEquals(methods, ["GET", "POST"]);
                    assertEquals(otherRequests, 0);
                    assertEquals(
                        (await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))?.attrs.collaborationState,
                        undefined,
                    );
                    assertEquals((await readSecretStore(store)).records[key], undefined);
                },
                (request, serve) => {
                    methods.push(request.method);
                    return request.method === redirectMethod ? Response.redirect(otherUrl, 307) : serve(request);
                },
            );
        } finally {
            otherServer.stop(true);
        }
    });
});

test("unshare recovers real local state when the remote Space is already deleted", async () => {
    await withRuntimeCommandFixture("runwield-plan-collaboration-deleted-", async ({ projectRoot }) => {
        await withCollaborationServer(async ({ serverUrl }) => {
            await seedPlan(projectRoot, "deleted-remote");
            const shared = await sharePlanForReview({
                target: "deleted-remote",
                cwd: projectRoot,
                planServer: serverUrl,
            });
            const maintainer = parseCollaborationUrl(shared.maintainerUrl);
            const client = createCollaborationClient({
                serverUrl,
                bearerCapability: maintainer.bearerCapability,
                fetch: SYSTEM_COLLABORATION_FETCH,
            });
            await client.deleteSharedSpace(shared.spaceId);

            const result = await unsharePlan({ target: "deleted-remote", cwd: projectRoot, force: true });
            assertEquals(result.alreadyDeleted, true);
            assertEquals(result.localMetadataCleared, true);
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("deleted-remote"))?.attrs.collaborationState,
                undefined,
            );
            assertEquals(Object.keys((await readSecretStore(getGlobalSecretStoreLocation())).records).length, 0);
        });
    });
});

const unstartedSharedFixture = defineCommittedGitFixture({ ".gitignore": ".wld/internal/\n" });

test("unstarted shared child refuses push and unshare before changing remote revisions or secrets", async () => {
    await withRuntimeCommandFixture("unstarted-shared-child-", async () => {
        await withCollaborationServer(async ({ serverUrl }) => {
            const repo = await unstartedSharedFixture.checkout();
            await withRetainedPlanFixture(repo, async () => {
                await seedPlan(repo, "epic/child");
                const shared = await sharePlanForReview({ cwd: repo, target: "epic/child", planServer: serverUrl });
                const plan = await checkoutPlanDocuments.open(repo).load("epic/child");
                assert(plan);
                await seedStoredPlan(repo, "epic", "# Epic\n", {
                    planId: "epic-id",
                    classification: "PROJECT",
                    status: "ready_for_work",
                    targetBranch: "epic-target",
                });
                await fsWriteFile(
                    plan.path,
                    injectFrontMatter(plan.body, {
                        ...plan.attrs,
                        parentPlan: "epic",
                        targetBranch: "epic-target",
                    }),
                );
                await git(repo, ["add", "."]);
                await git(repo, ["commit", "-m", "shared child on Epic branch"]);
                await git(repo, ["branch", "epic-target"]);
                await fsWriteFile(
                    plan.path,
                    (await fsReadFile(plan.path, "utf8")).replace("Initial fixture body.", "Updated fixture body."),
                );
                const before = await fsReadFile(plan.path, "utf8");
                const secrets = await readSecretStore(getGlobalSecretStoreLocation());
                const maintainer = parseCollaborationUrl(shared.maintainerUrl);
                const client = createCollaborationClient({
                    serverUrl,
                    bearerCapability: maintainer.bearerCapability,
                    fetch: SYSTEM_COLLABORATION_FETCH,
                });
                const remote = await client.getSharedSpace(shared.spaceId);
                await assertRejects(
                    () => pushPlanRevision({ cwd: repo, target: "epic/child" }),
                    PlanningNotStartedError,
                );
                await assertRejects(
                    () => unsharePlan({ cwd: repo, target: "epic/child", force: true }),
                    PlanningNotStartedError,
                );
                assertEquals(await client.getSharedSpace(shared.spaceId), remote);
                assertEquals(await readSecretStore(getGlobalSecretStoreLocation()), secrets);
                assertEquals(await fsReadFile(plan.path, "utf8"), before);
                assertEquals(await listEntries(repo), []);
            });
        });
    });
});

test("admitted package sharing keeps remote revisions and refuses independent local edits", async () => {
    const { packageFixture, create, read } =
        await import("../../../../test-support/integration/plans/testing/plan-package-fixture.ts");
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const f = await packageFixture();
    try {
        await create(f.identity, { controller: { validationCiAttempts: 3 } });
        await checkoutPlanAccess.withAccess(
            f.root,
            (await checkoutPlanAccess.select(f.root, "plan-one"))!,
            async () => {
                await withCollaborationServer(async ({ serverUrl }) => {
                    const shared = await sharePlanForReview({ target: "one", cwd: f.root, planServer: serverUrl });
                    assertEquals(shared.revision, 1);
                    const document = await checkoutPlanDocuments.readPackageDocument("plan-one");
                    assertEquals(document.writable, false);
                    await assertRejects(() =>
                        checkoutPlanUpdates.savePackageDocument(
                            "plan-one",
                            "context.md",
                            document.revision,
                            "unapproved local write",
                        ),
                    );
                    await fsWriteFile(join((await read(f.identity)).path, "context.md"), "# Maintainer revision\n");
                    const pushed = await pushPlanRevision({ target: "one", cwd: f.root });
                    assertEquals(pushed.revision, 2);
                    const pulled = await pullPlanForRevision({ target: "one", cwd: f.root });
                    assertEquals(pulled.revision, 2);
                    assertEquals((await read(f.identity)).metadata.controller.validationCiAttempts, 3);
                    const maintainer = parseCollaborationUrl(shared.maintainerUrl);
                    const client = createCollaborationClient({
                        serverUrl,
                        bearerCapability: maintainer.bearerCapability,
                        fetch: SYSTEM_COLLABORATION_FETCH,
                    });
                    await client.appendRevision(shared.spaceId, {
                        payloadCiphertext: "opaque-concurrent-revision",
                        expectedRevision: 3,
                    });
                    const before = await read(f.identity);
                    await assertRejects(
                        () => pushPlanRevision({ target: "one", cwd: f.root }),
                        Error,
                        "Run `wld plans pull` before pushing",
                    );
                    assertEquals((await read(f.identity)).metadata, before.metadata);
                    assertEquals(await fsReadFile(join(before.path, "context.md"), "utf8"), "# Maintainer revision\n");
                });
            },
        );
    } finally {
        await f.cleanup();
    }
});
