import { authenticatedProjectStoreRequest } from "./project-store-request.ts";
import { workRecords } from "@runwield/plans/work-records";
import { createRemoteWorkspaceApp } from "../../ui/workspace/server.ts";
import { serveHttp } from "../http-server.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { equal, ok, deepEqual, rejects } from "node:assert/strict";
import { mkdtemp, mkdir, readdir, stat, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getHomeDir } from "../../constants.ts";
import { withProcessGlobalTestLock } from "../../testing/process-global-lock.ts";
import { defineCommittedGitFixture, git } from "../git-test-fixture.ts";
import { startRemoteControlService } from "./control.ts";
import { writeManagedStoreSshFixture } from "./managed-store-ssh-fixture.ts";
import { ProjectStoreClient } from "./project-store-client.ts";
import { PROJECT_STORE_REVIEW_ANSWER_HEADER, type ProjectStoreBinding } from "@runwield/plans/project-store-wire";
import type { ProjectStoreRequest } from "./project-store-protocol.ts";
import type { ProjectStoreCommand, ProjectStoreReply } from "../../plan-store/index.ts";

const gitFixture = defineCommittedGitFixture({ "README.md": "Remote source\n" });

export async function qualifyManagedStoreActivation(
    remoteTarget: boolean,
    copyDocuments: boolean,
    recordParent: boolean,
): Promise<void> {
    await withProcessGlobalTestLock(async () => {
        const root = await realpath(await gitFixture.checkout());
        const temporary = await realpath(await mkdtemp(join(tmpdir(), "managed-store-activation-")));
        const remoteHome = join(temporary, "remote-home");
        const bin = join(temporary, "bin");
        await mkdir(remoteHome);
        await mkdir(bin);
        if (remoteTarget) {
            const upstream = join(temporary, "upstream.git");
            await git(root, ["clone", "--bare", root, upstream]);
            await git(root, ["remote", "add", "origin", upstream]);
            await git(root, ["config", "branch.main.remote", "origin"]);
            await git(root, ["config", "branch.main.merge", "refs/heads/main"]);
        }
        await writeManagedStoreSshFixture(bin, remoteHome);
        const previousPath = process.env.PATH;
        process.env.PATH = `${bin}:${previousPath}`;
        const build = { buildId: "a".repeat(64), protocol: 1 };
        const control = startRemoteControlService(build, undefined, undefined, "", {
            host: "fixture-host",
            cwd: root,
            remoteHome,
            executable: "/verified/runtime/wld",
        });
        const endpoint = `http://127.0.0.1:${control.port}`;
        const headers = { Authorization: `Bearer ${control.credential}` };
        const collaboration = createRemoteWorkspaceApp({ mode: "remote" });
        const collaborationServer = serveHttp(
            { hostname: "127.0.0.1", port: 0, onListen: () => {} },
            collaboration.handler(),
        );
        if (collaborationServer.addr.transport !== "tcp") throw new Error("Collaboration fixture requires TCP.");
        const collaborationUrl = `http://127.0.0.1:${collaborationServer.addr.port}`;
        const preparationOperationId = randomUUID();
        const preparationHeaders: (string | null)[] = [];
        const rejectedCommands: string[] = [];
        let returnedHistoricalPull = false;
        const executionConnection = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(request) {
                const url = new URL(request.url);
                let command: ProjectStoreCommand | undefined;
                if (url.pathname === "/project-store") {
                    const storeRequest: ProjectStoreRequest = await request.clone().json();
                    command = storeRequest.command;
                    if (command.kind === "review-decision" && command.operationId === preparationOperationId) {
                        preparationHeaders.push(request.headers.get(PROJECT_STORE_REVIEW_ANSWER_HEADER));
                    }
                }
                const response = await fetch(new Request(new URL(url.pathname + url.search, endpoint), request));
                if (command && !response.ok) {
                    let kind: string = command.kind;
                    if (command.kind === "collaboration") {
                        const { intent } = command;
                        kind = intent.action;
                        if (intent.action === "pull") {
                            const source = command.planId
                                ? "by ID"
                                : intent.options.to
                                  ? "with a new name"
                                  : "from a reference";
                            kind += ` ${source}`;
                        }
                    }
                    rejectedCommands.push(`${kind} (${response.status})`);
                }
                if (response.ok && command?.kind === "read-collaboration-result" && !returnedHistoricalPull) {
                    const reply: ProjectStoreReply = await response.clone().json();
                    const { result } = reply;
                    if ("collaborationResult" in result && result.collaborationResult.action === "pull") {
                        const { planId: _planId, ...value } = result.collaborationResult.value;
                        ok(value.attrs.planId);
                        returnedHistoricalPull = true;
                        return Response.json({ ...reply, result: { collaborationResult: { action: "pull", value } } });
                    }
                }
                return response;
            },
        });
        let healthTimer: ReturnType<typeof setInterval> | undefined;
        try {
            for (const action of ["handshake", "readiness"]) {
                const response = await fetch(`${endpoint}/${action}`, {
                    method: "POST",
                    headers,
                    body: action === "handshake" ? JSON.stringify(build) : undefined,
                });
                equal(response.status, 200);
            }
            healthTimer = setInterval(() => {
                void fetch(`${endpoint}/health`, { method: "POST", headers }).catch(() => {});
            }, 1000);
            equal((await readdir(remoteHome)).length, 0);
            equal(
                (
                    await fetch(`${endpoint}/project-store/admit`, {
                        method: "POST",
                        headers,
                        body: JSON.stringify({ cwd: "/another-target" }),
                    })
                ).status,
                400,
            );
            const mountedResources = join(temporary, "mounted-resources");
            await mkdir(mountedResources);
            const publicJourney = await captureForegroundProcess(process.execPath, {
                cwd: root,
                args: [new URL("./managed-store-client.ts", import.meta.url).pathname],
                env: {
                    ...process.env,
                    HOME: remoteHome,
                    WLD_TEST_SANDBOX_HOME: remoteHome,
                    MNEMOTECA_DB_PATH: join(remoteHome, "mnemoteca.db"),
                },
                stdinText:
                    JSON.stringify({
                        cwd: root,
                        copyDocuments,
                        recordParent,
                        remoteTarget,
                        collaborationUrl,
                        preparationOperationId,
                        connection: { port: executionConnection.port, credential: control.credential },
                        resources: {
                            globalRoot: mountedResources,
                            personalOwner: { kind: "managed-remote", identity: getHomeDir() },
                        },
                    }) + "\n",
            });
            equal(
                publicJourney.code,
                0,
                `${new TextDecoder().decode(publicJourney.stderr)}\nRejected owner commands: ${rejectedCommands.join(", ")}`,
            );
            equal(returnedHistoricalPull, true);
            deepEqual(preparationHeaders, [null], "Preparing execution must not acknowledge a complete review");
            const publicResult: {
                retainedRecordId: string;
                retainedPlanId: string;
                retainedAttemptId: string;
                retainedExecutionCwd: string;
                planId: string;
                attemptId: string;
                recordId: string;
                executionCwd: string;
                registryPath: string;
                legacyRuntime: string;
            } = JSON.parse(new TextDecoder().decode(publicJourney.stdout));
            ok(publicResult.planId);
            ok(publicResult.attemptId);
            ok(publicResult.executionCwd.startsWith(`${remoteHome}/.wld/`));
            await rejects(stat(publicResult.executionCwd), { code: "ENOENT" });
            equal(
                await git(remoteTarget ? join(temporary, "upstream.git") : root, ["show", "main:managed-code.txt"]),
                "delivered code",
            );
            ok(publicResult.registryPath.startsWith(`${remoteHome}/.wld/projects/`));
            ok((await stat(publicResult.registryPath)).isFile());
            await rejects(stat(join(root, ".wld", "internal")), { code: "ENOENT" });
            await rejects(stat(join(publicResult.legacyRuntime, "internal")), { code: "ENOENT" });
            const response = await fetch(`${endpoint}/project-store/admit`, { method: "POST", headers });
            equal(response.status, 200);
            const binding: ProjectStoreBinding = await response.json();
            const client = new ProjectStoreClient(
                authenticatedProjectStoreRequest(endpoint, control.credential),
                binding,
            );
            await rejects(stat(publicResult.retainedExecutionCwd), { code: "ENOENT" });
            equal(
                await git(remoteTarget ? join(temporary, "upstream.git") : root, ["show", "main:resumed-sentinel.txt"]),
                "Original execution resumed.",
            );
            const retained = (
                await client.execute({
                    kind: "read-retained-execution",
                    reference: publicResult.retainedPlanId,
                    attemptId: publicResult.retainedAttemptId,
                })
            ).result;
            ok("retainedExecution" in retained && retained.retainedExecution?.cleanupComplete);
            ok("retainedExecution" in retained && retained.retainedExecution?.controller.state.verifiedAt);

            if (recordParent) {
                const parentText = await git(remoteTarget ? join(temporary, "upstream.git") : root, [
                    "show",
                    "main:docs/plans/retained-parent.md",
                ]);
                ok(parentText.includes("status: user_verified") || parentText.includes('status: "user_verified"'));
                ok(parentText.includes("Accepted original parent."));
            }
            const retainedRecords = (await client.execute({ kind: "record-catalog" })).result;
            ok(
                "recordResources" in retainedRecords &&
                    retainedRecords.recordResources.some(
                        (record) =>
                            record.attrs.recordId === publicResult.retainedRecordId &&
                            record.attrs.status === "approved",
                    ),
            );
            ok(publicResult.recordId);
            const recorded = await client.execute({
                kind: "read-record",
                planId: publicResult.planId,
                recordId: publicResult.recordId,
            });
            ok("records" in recorded.result);
            equal(recorded.result.records.length, 1);
            equal(workRecords.documents.parse(recorded.result.records[0].markdown).attrs.status, "approved");
            const matches = await client.execute({
                kind: "search-records",
                planId: publicResult.planId,
                query: "Managed delivery",
                limit: 10,
            });
            ok(
                "records" in matches.result &&
                    matches.result.records.some((record) => record.recordId === publicResult.recordId),
            );
            ok(
                (
                    await stat(
                        join(
                            getHomeDir(),
                            ".wld",
                            "projects",
                            binding.projectId,
                            "internal",
                            "work-records",
                            "index.sqlite3",
                        ),
                    )
                ).isFile(),
            );
            await rejects(stat(join(remoteHome, ".wld", "projects", binding.projectId, "work-records")), {
                code: "ENOENT",
            });
            await rejects(stat(join(remoteHome, ".wld", "projects", binding.projectId, "internal", "work-records")), {
                code: "ENOENT",
            });
            const operationId = randomUUID();
            const creation: ProjectStoreCommand = {
                kind: "create-plan",
                operationId,
                input: {
                    planName: "managed",
                    contextMarkdown: "# Laptop Plan\n",
                    definition: { targetBranch: "main" },
                },
            };
            const [authored, duplicate] = await Promise.all([client.execute(creation), client.execute(creation)]);
            deepEqual(duplicate, authored);
            ok("status" in authored.result && authored.result.status === "completed");
            const { planId } = authored.result;
            ok(planId && planId !== operationId);
            const listed = await client.execute({ kind: "list-plans" });
            ok("plans" in listed.result);
            const expectedActive = [
                "abandoned-original",
                "import-source",
                "managed",
                "managed-sequence",
                "managed-sequence/first",
                "managed-sequence/second",
                "renamed-public-tool",
                "recovery",
                "retained",
                ...(recordParent ? ["retained-parent"] : []),
            ];
            deepEqual(listed.result.plans.map((plan) => plan.name).sort(), expectedActive.sort());
            ok(listed.result.plans.some((plan) => plan.attrs.planId === planId));
            for (const event of ["review_approved", "readiness_passed"] as const) {
                const document = await client.execute({ kind: "read", planId, resource: "context.md" });
                ok("revision" in document.result);
                await client.execute({
                    kind: "record-event",
                    event,
                    operationId: randomUUID(),
                    planId,
                    expectedRevision: document.result.revision!,
                });
            }
            const ready = await client.execute({ kind: "read", planId, resource: "context.md" });
            ok("revision" in ready.result);
            const reservation = {
                kind: "reserve-execution" as const,
                operationId: randomUUID(),
                planId,
                expectedRevision: ready.result.revision!,
                reservation: { targetBranch: "main" },
            };
            const reserved = await client.execute(reservation);
            ok("attemptId" in reserved.result && reserved.result.attemptId);
            deepEqual(await client.execute(reservation), reserved);
            const ownerPath = join(
                getHomeDir(),
                ".wld",
                "projects",
                binding.projectId,
                "plans",
                "managed",
                "context.md",
            );
            equal(await readFile(ownerPath, "utf8"), "# Laptop Plan\n");
            await rejects(stat(join(remoteHome, ".wld", "projects", binding.projectId, "plans")), {
                code: "ENOENT",
            });
        } finally {
            executionConnection.stop(true);
            if (healthTimer) clearInterval(healthTimer);
            await control.close();
            await collaborationServer.shutdown();
            collaboration.adapter.close();
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
        }
    });
}
