import { projects } from "@runwield/projects";
import { test } from "node:test";
import { equal, ok, rejects } from "node:assert/strict";
import { rename, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { withProcessGlobalTestLock } from "../../../../src/testing/process-global-lock.ts";
import { getHomeDir } from "../../../../src/constants.ts";
import { defineCommittedGitFixture, git } from "../../../../src/shared/git-test-fixture.ts";
import { listManifests } from "@runwield/session-runtime/persistence/testing";
import { listProjectsFromDisk } from "@runwield/session-runtime/persistence/host";
import { writeProjectIdentitySshFixture } from "./testing/project-identity-test-fixture.ts";
import { startRemoteControlService } from "./control.ts";
import { RemoteSessionControl } from "@runwield/session-runtime/remote";
import type { ResolvedRemoteTarget } from "./target.ts";
import { listSavedRemoteSessions } from "./laptop-session-control.ts";

const repository = defineCommittedGitFixture({ "README.md": "Remote Session rebinding\n" });

for (const retainIdentity of [true, false])
    test(
        retainIdentity
            ? "managed Guide Sessions retain verified identity and writer exclusion across a repository rename"
            : "a remote rename cannot inherit a Session after its Project identity is replaced",
        async () => {
            await withProcessGlobalTestLock(async () => {
                const originalRoot = await realpath(await repository.checkout());
                const fixtureRoot = join(getHomeDir(), "managed-session-rebinding", crypto.randomUUID());
                const baseDir = join(fixtureRoot, "sessions");
                const bin = join(fixtureRoot, "bin");
                const remoteHome = join(fixtureRoot, "remote-home");
                await Promise.all([mkdir(bin, { recursive: true }), mkdir(remoteHome, { recursive: true })]);
                await writeProjectIdentitySshFixture(bin, remoteHome);
                const previousPath = process.env.PATH;
                process.env.PATH = [bin, previousPath].join(delimiter);
                const services: ReturnType<typeof startRemoteControlService>[] = [];
                let root = originalRoot;
                const host = {
                    hostname: "fixture-host",
                    user: "developer",
                    port: 22,
                    hostKeyFingerprint: "SHA256:verified",
                };
                async function connect() {
                    const target: ResolvedRemoteTarget = {
                        host,
                        cwd: root,
                        home: remoteHome,
                        os: "Linux",
                        arch: "x86_64",
                        gitRoot: root,
                        gitDir: join(root, ".git"),
                        gitCommonDir: join(root, ".git"),
                        primaryRoot: root,
                        isWorktree: false,
                    };
                    const identity = { buildId: "a".repeat(64), protocol: 1 };
                    const service = startRemoteControlService(
                        identity,
                        { baseDir, target, targetLabel: `fixture:${root}` },
                        undefined,
                        "",
                        {
                            host: "fixture-host",
                            cwd: root,
                            remoteHome: remoteHome,
                            executable: join(remoteHome, "wld"),
                        },
                    );
                    services.push(service);
                    const endpoint = `http://127.0.0.1:${service.port}`;
                    const headers = { Authorization: `Bearer ${service.credential}` };
                    for (const action of ["handshake", "readiness"]) {
                        const response = await fetch(`${endpoint}/${action}`, {
                            method: "POST",
                            headers,
                            body: action === "handshake" ? JSON.stringify(identity) : undefined,
                        });
                        equal(response.status, 200);
                        await response.text();
                    }
                    return {
                        service,
                        client: new RemoteSessionControl({ port: service.port, credential: service.credential }),
                        async save(operation: string, sequence: number, kind: string, contents = "") {
                            const response = await fetch(`${endpoint}/session/request`, {
                                method: "POST",
                                headers,
                                body: JSON.stringify({ operation, sequence, kind, contents }),
                            });
                            equal(response.status, 200);
                            return await response.json();
                        },
                    };
                }
                try {
                    const admit = () =>
                        projects.checkout.admit(root, {
                            context: {
                                executionAccountHome: remoteHome,
                                personalOwner: { kind: "managed-remote", identity: getHomeDir() },
                            },
                        });
                    const admitted = await admit();
                    ok(admitted.kind === "existing");
                    const first = await connect();
                    const sessionId = crypto.randomUUID();
                    const operation = await first.client.create(sessionId);
                    await first.save(operation, 0, "hydrate");
                    await first.save(
                        operation,
                        1,
                        "append",
                        JSON.stringify({
                            type: "message",
                            id: "rename-sentinel",
                            parentId: null,
                            timestamp: new Date().toISOString(),
                            message: {
                                role: "user",
                                content: [{ type: "text", text: "Managed rename sentinel" }],
                                timestamp: Date.now(),
                            },
                        }) + "\n",
                    );
                    const project = listProjectsFromDisk(baseDir)[0];
                    equal(project.projectId, admitted.identity.projectId);
                    equal(
                        listManifests(project.sessionDirectory, true)[0].manifest.projectId,
                        admitted.identity.projectId,
                    );
                    await first.client.checkpoint(operation);
                    equal(projects.home.find(admitted.identity.projectId, admitted.identity.repositoryId), null);
                    equal((await first.client.list())[0].id, sessionId);
                    await first.service.close();
                    root = `${root}-renamed`;
                    await rename(originalRoot, root);
                    if (!retainIdentity) {
                        for (const key of ["runwield.projectId", "runwield.repositoryId"]) {
                            await git(root, ["config", "--unset", key]);
                        }
                        equal((await admit()).kind, "existing");
                    }
                    const next = await connect();
                    const sessions = await next.client.list();
                    if (!retainIdentity) {
                        equal(sessions.length, 0);
                        await rejects(next.client.begin(sessionId), /refused begin/);
                        equal(listSavedRemoteSessions(baseDir)[0].summary.id, sessionId);
                        return;
                    }
                    equal(sessions.length, 1);
                    equal(sessions[0].id, sessionId);
                    equal(sessions[0].firstMessage, "Managed rename sentinel");
                    const resumed = await next.client.begin(sessionId);
                    const contents = (await next.save(resumed, 0, "hydrate")).contents;
                    ok(contents.includes("Managed rename sentinel"));
                    equal(JSON.parse(contents.split("\n")[0]).cwd, originalRoot);
                    const records = await next.save(resumed, 1, "records");
                    equal(JSON.parse(records.contents).projectId, admitted.identity.projectId);
                    const contender = await connect();
                    await rejects(contender.client.begin(sessionId), /refused begin/);
                    await next.client.checkpoint(resumed);
                    const acquired = await contender.client.begin(sessionId);
                    await contender.save(acquired, 0, "hydrate");
                    await contender.client.checkpoint(acquired);
                    host.hostKeyFingerprint = "SHA256:another-host";
                    const wrongHost = await connect();
                    equal((await wrongHost.client.list()).length, 0);
                    await rejects(wrongHost.client.begin(sessionId), /refused begin/);
                    host.hostKeyFingerprint = "SHA256:verified";
                    const originalHome = getHomeDir();
                    const otherHome = join(originalHome, "different-personal-owner");
                    await mkdir(otherHome);
                    process.env.HOME = otherHome;
                    try {
                        const wrongOwner = await connect();
                        equal((await wrongOwner.client.list()).length, 0);
                        await rejects(wrongOwner.client.begin(sessionId), /refused begin/);
                    } finally {
                        process.env.HOME = originalHome;
                    }
                    for (const key of ["runwield.projectId", "runwield.repositoryId"]) {
                        const original = await git(root, ["config", "--get", key]);
                        await git(root, ["config", key, crypto.randomUUID()]);
                        try {
                            const wrongRepository = await connect();
                            equal((await wrongRepository.client.list()).length, 0);
                            await rejects(wrongRepository.client.begin(sessionId), /refused begin/);
                        } finally {
                            await git(root, ["config", key, original]);
                        }
                    }
                    const checkoutMarker = join(root, ".git", "runwield-checkout-id");
                    const marker = await readFile(checkoutMarker, "utf8");
                    await writeFile(checkoutMarker, crypto.randomUUID());
                    try {
                        const wrongCheckout = await connect();
                        equal((await wrongCheckout.client.list()).length, 0);
                        await rejects(wrongCheckout.client.begin(sessionId), /refused begin/);
                    } finally {
                        await writeFile(checkoutMarker, marker);
                    }
                    equal((await next.client.list())[0].id, sessionId);
                    equal(listSavedRemoteSessions(baseDir).length, 1);
                } finally {
                    for (const service of services) await service.close();
                    process.env.PATH = previousPath;
                    await Promise.all([
                        rm(root, { recursive: true, force: true }),
                        rm(fixtureRoot, { recursive: true }),
                    ]);
                }
            });
        },
    );
