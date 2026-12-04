import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { equal, notEqual, ok } from "node:assert/strict";
import { projects } from "@runwield/projects";
import type { ProjectPlanLifecycleResult } from "@runwield/plans/lifecycle";
import { defineCommittedGitFixture, git } from "../git-test-fixture.ts";
import { startRemoteControlService } from "./control.ts";
import { getHomeDir } from "../../constants.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import type { RemoteInteractiveConfig } from "./entry.ts";
import { writeManagedStoreSshFixture } from "./managed-store-ssh-fixture.ts";

const repository = defineCommittedGitFixture({ "README.md": "Composed remote owner\n" });

type ComposedCommandOptions =
    string | ManagedSharingFixtureOptions | ProjectPlanLifecycleResult | ManagedPlanWriteFixtureOptions;

interface ManagedPlanWriteFixtureOptions {
    planId: string;
    revision: string;
    preferredName?: string;
    attemptId?: string;
}

interface ManagedSharingFixtureOptions {
    planServer?: string;
    defaultPlanServer?: string;
    maintainerUrl?: string;
    preferredName?: string;
    confirmationUrl?: string;
    forceUnshare?: boolean;
    planId?: string;
    planIds?: readonly string[];
    projectId?: string;
    cwd?: string;
}

export async function composedRemoteFixture(allowRecoveryFaults = false) {
    const root = await realpath(await repository.checkout());
    const temporary = await realpath(await mkdtemp(join(tmpdir(), "composed-remote-")));
    const remoteHome = join(temporary, "remote-home");
    const bin = join(temporary, "bin");
    const upstream = join(temporary, "upstream.git");
    await mkdir(remoteHome);
    await mkdir(bin);
    await git(root, ["clone", "--bare", root, upstream]);
    await git(root, ["remote", "add", "origin", upstream]);
    await git(root, ["config", "branch.main.remote", "origin"]);
    await git(root, ["config", "branch.main.merge", "refs/heads/main"]);
    const recoveryFaultPath = join(temporary, "recovery-fault.json");
    const disabledSshLogPath = join(temporary, "disabled-ssh.log");
    await writeManagedStoreSshFixture(bin, remoteHome, {
        disabledSshLogPath,
        recoveryFaultPath: allowRecoveryFaults ? recoveryFaultPath : undefined,
    });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath}`;
    const build = { buildId: "a".repeat(64), protocol: 1 };
    const control = startRemoteControlService(
        build,
        {
            baseDir: join(temporary, "laptop-sessions"),
            targetLabel: `fixture-host:${root}`,
            target: {
                host: { hostname: "fixture-host", user: "developer", port: 22, hostKeyFingerprint: "SHA256:verified" },
                cwd: root,
                home: remoteHome,
                os: "Linux",
                arch: "x86_64",
                gitRoot: root,
                gitDir: join(root, ".git"),
                gitCommonDir: join(root, ".git"),
                primaryRoot: root,
                isWorktree: false,
            },
        },
        undefined,
        "",
        { host: "fixture-host", cwd: root, remoteHome, executable: "/verified/runtime/wld" },
    );
    const endpoint = `http://127.0.0.1:${control.port}`;
    const headers = { Authorization: `Bearer ${control.credential}` };
    for (const action of ["handshake", "readiness"])
        equal(
            (
                await fetch(`${endpoint}/${action}`, {
                    method: "POST",
                    headers,
                    body: action === "handshake" ? JSON.stringify(build) : undefined,
                })
            ).status,
            200,
        );
    const health = setInterval(() => {
        void fetch(`${endpoint}/health`, { method: "POST", headers }).catch(() => {});
    }, 1000);
    const mounted = join(temporary, "mounted");
    await mkdir(mounted);
    const input: Pick<RemoteInteractiveConfig, "cwd" | "resources" | "connection"> = {
        cwd: root,
        connection: { port: control.port, credential: control.credential },
        resources: { globalRoot: mounted, personalOwner: { kind: "managed-remote", identity: getHomeDir() } },
    };
    let stopped = false;
    async function disconnect() {
        if (stopped) return;
        stopped = true;
        clearInterval(health);
        await control.close();
    }
    async function runRaw(command: string, port = control.port, argument?: ComposedCommandOptions) {
        const options = typeof argument === "string" ? { attemptId: argument } : argument;
        return await captureForegroundProcess(process.execPath, {
            cwd: options && "cwd" in options ? (options.cwd ?? root) : root,
            args: [
                new URL("./composed-store-process.ts", import.meta.url).pathname,
                command,
                JSON.stringify({ ...input, connection: { ...input.connection, port }, ...options }),
            ],
            env: {
                ...process.env,
                HOME: remoteHome,
                WLD_TEST_SANDBOX_HOME: remoteHome,
                MNEMOTECA_DB_PATH: join(remoteHome, "mnemoteca.db"),
            },
        });
    }
    return {
        root,
        remoteHome,
        upstream,
        recoveryFaultPath,
        input,
        endpoint,
        headers,
        runRaw,
        async addLinkedCheckout() {
            const linked = join(temporary, "linked");
            await git(root, ["worktree", "add", "-b", "linked", linked]);
            const context = { executionAccountHome: remoteHome, personalOwner: input.resources.personalOwner! };
            const original = projects.checkout.inspect(root, { context });
            const checkout = await projects.checkout.admit(linked, { context });
            ok(original.kind === "existing" && checkout.kind === "existing");
            equal(checkout.identity.projectId, original.identity.projectId);
            equal(checkout.identity.repositoryId, original.identity.repositoryId);
            notEqual(checkout.identity.checkoutId, original.identity.checkoutId);
            return checkout.identity.checkoutRoot;
        },
        async interruptRecreateAfterGitAdd() {
            const executable = Bun.which("git");
            if (!executable) throw new Error("Fixture requires Git.");
            const wrapper = join(bin, "git");
            const boundary = join(temporary, "interrupted-git-add.json");
            const configuration = { executable, boundary };
            await writeFile(
                wrapper,
                `#!/usr/bin/env python3
import json, os, signal, subprocess, sys
config = json.loads(${JSON.stringify(JSON.stringify(configuration))})
args = sys.argv[1:]
result = subprocess.run([config['executable'], *args])
if result.returncode == 0 and args[:2] == ['worktree', 'add'] and '-b' in args[2:]:
    branch_flag = args.index('-b', 2)
    branch, path, base = args[branch_flag + 1:]
    with open(config['boundary'], 'w') as marker:
        json.dump({'branch': branch, 'path': path, 'baseCommit': base}, marker)
    os.kill(os.getppid(), signal.SIGKILL)
sys.exit(result.returncode)
`,
                { mode: 0o700 },
            );
            try {
                const interrupted = await runRaw("managed-recovery-recreate");
                const marker = await readFile(boundary, "utf8").catch((cause) => {
                    throw new Error(
                        `Recovery did not reach Git creation (exit ${interrupted.code}): ${new TextDecoder().decode(interrupted.stderr.length ? interrupted.stderr : interrupted.stdout)}`,
                        {
                            cause,
                        },
                    );
                });
                const worktree: { branch: string; path: string; baseCommit: string } = JSON.parse(marker);
                return { interrupted, worktree };
            } finally {
                await rm(wrapper);
            }
        },
        async withoutSsh<Result>(run: () => Promise<Result>) {
            await writeFile(disabledSshLogPath, "");
            try {
                const result = await run();
                equal(await readFile(disabledSshLogPath, "utf8"), "", "Ordinary Plan read attempted SSH");
                return result;
            } finally {
                await rm(disabledSshLogPath);
            }
        },
        async run(command: string, port?: number, argument?: ComposedCommandOptions) {
            const result = await runRaw(command, port, argument);
            equal(result.code, 0, new TextDecoder().decode(result.stderr));
            return new TextDecoder().decode(result.stdout).trim();
        },
        disconnect,
        async cleanup() {
            await disconnect();
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            await rm(root, { recursive: true, force: true });
            await rm(temporary, { recursive: true, force: true });
        },
    };
}
