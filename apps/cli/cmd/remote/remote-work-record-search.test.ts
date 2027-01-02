import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { withProcessGlobalTestLock } from "../../../../test-support/process-global-lock.ts";
import { startRemoteControlService } from "./control.ts";
import { writeProjectIdentitySshFixture } from "./testing/project-identity-test-fixture.ts";
import { withRemoteWorkflowFixture } from "./testing/remote-runtime-test-fixture.ts";

const realMnemoteca = Bun.which("mnemoteca");

test("CORE-WR-5: managed remote search ranks on the laptop without a remote executable or database", async () => {
    assert(realMnemoteca, "Mnemoteca must be installed on the laptop fixture");
    await withRemoteWorkflowFixture(async (fixture) => {
        const bin = join(fixture.homeDir, "laptop-search-bin");
        await mkdir(bin);
        await symlink(realMnemoteca, join(bin, "mnemoteca"));
        const originalPath = process.env.PATH;
        process.env.PATH = `${bin}${delimiter}${originalPath}`;
        try {
            const project = await projects.open(fixture.remoteProject);
            const { workRecords } = openPlanStore(project);
            const other = await workRecords.write({
                name: "lower",
                body: "Mentions the vineyard in a much longer report.",
            });
            const top = await workRecords.write({
                name: "higher",
                body: "# Vineyard\n\n## Summary\nThe vineyard grows grapes.",
            });
            const remote = await fixture.start();
            await remote.read();
            await remote.send({ kind: "work-record-search", text: "vineyard" });
            const result = await remote.read();
            assert.equal(result.ok, true, result.error ?? "Remote Work Record search failed");
            assert.deepEqual(result.recordIds, [top.id, other.id]);
            await remote.send({ kind: "disconnect-work-record-search", text: "vineyard" });
            const disconnected = await remote.read();
            assert.equal(disconnected.ok, false);
            assert.match(disconnected.error ?? "", /Remote Work Record search requires the laptop service/);
            await assert.rejects(stat(join(fixture.remoteHome, "memory.db")), { code: "ENOENT" });
            await assert.rejects(stat(join(fixture.remoteHome, ".cache", "runwield", "work-record-index")), {
                code: "ENOENT",
            });
            assert(
                !(await readdir(fixture.resources, { recursive: true })).some((name) => /mnemoteca.*\.db$/.test(name)),
            );
        } finally {
            if (originalPath === undefined) delete process.env.PATH;
            else process.env.PATH = originalPath;
        }
    });
});

test("CORE-WR-5: laptop search requires authentication and independently verified Project admission", async () => {
    await withProcessGlobalTestLock(async () => {
        const root = await realpath(await mkdtemp(join(getHomeDir(), "remote-record-search-")));
        const checkout = join(root, "checkout");
        const remoteHome = join(root, "remote-home");
        const bin = join(root, "bin");
        await Promise.all([mkdir(checkout), mkdir(remoteHome), mkdir(bin)]);
        const trace = join(root, "ssh-trace.jsonl");
        await writeProjectIdentitySshFixture(bin, remoteHome, trace);
        const originalPath = process.env.PATH;
        process.env.PATH = `${bin}${delimiter}${originalPath}`;
        const build = { buildId: "a".repeat(64), protocol: 1 };
        const service = startRemoteControlService(build, undefined, undefined, "", {
            host: "fixture-host",
            cwd: checkout,
            remoteHome,
            executable: join(remoteHome, "wld"),
        });
        const send = (path: string, body?: string, credential = service.credential) =>
            fetch(`http://127.0.0.1:${service.port}/${path}`, {
                method: "POST",
                headers: { Authorization: `Bearer ${credential}` },
                body,
            });
        const payload = (projectId: string, query = "hyacinth") => ({
            requestId: crypto.randomUUID(),
            projectId,
            query,
            all: false,
        });
        const search = (input: ReturnType<typeof payload>, credential?: string) =>
            send("work-records/search", JSON.stringify(input), credential);
        try {
            assert.equal((await send("handshake", JSON.stringify(build))).status, 200);
            assert.equal((await send("readiness")).status, 200);
            assert.equal((await search(payload(crypto.randomUUID()), "wrong token")).status, 401);
            assert.equal((await search(payload(crypto.randomUUID(), "x".repeat(65536)))).status, 400);
            assert.equal(
                (await send("work-records/search", JSON.stringify({ ...payload(crypto.randomUUID()), extra: true })))
                    .status,
                400,
            );
            assert.equal((await search(payload(crypto.randomUUID()))).status, 409);
            const project = await projects.open(checkout);
            const { workRecords } = openPlanStore(project);
            const saved = await workRecords.write({ name: "flowers", body: "Hyacinth blooms early." });
            const input = payload(project.id);
            const response = await search(input);
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), { requestId: input.requestId, recordIds: [saved.id] });
            const probes = (await readFile(trace, "utf8")).trim().split("\n");
            assert.equal(probes.length, 2);
            assert.deepEqual(JSON.parse(probes[1]), {
                ssh: ["-T", "--", "fixture-host"],
                executable: join(remoteHome, "wld"),
                identity: { cwd: checkout, ownerIdentity: getHomeDir() },
            });
            assert.equal((await search(payload(crypto.randomUUID()))).status, 403);
            process.env.PATH = bin;
            const unavailable = await search(input);
            assert.equal(unavailable.status, 503);
            const receipt: { requestId: string; error: string } = await unavailable.json();
            assert.equal(receipt.requestId, input.requestId);
            assert.match(receipt.error, /requires mnemoteca/);

            const executable = join(bin, "mnemoteca");
            await writeFile(
                executable,
                `#!/bin/sh
printf '%s' "$$" > "$0.pid.tmp"
/bin/mv "$0.pid.tmp" "$0.pid"
while [ ! -f "$0.release" ]; do /bin/sleep 0.01; done
`,
                { mode: 0o700 },
            );
            const pending = search(input);
            try {
                const startDeadline = AbortSignal.timeout(3000);
                const pidFile = Bun.file(`${executable}.pid`);
                while (!(await pidFile.exists())) {
                    startDeadline.throwIfAborted();
                    await Bun.sleep(10);
                }
                const pid = Number(await pidFile.text());
                assert(pid > 1);
                service.requestShutdown();
                const deadline = AbortSignal.timeout(1500);
                const response = await Promise.race([
                    pending,
                    new Promise<never>((_, reject) => {
                        deadline.addEventListener("abort", () => reject(new Error("Search did not stop on shutdown")), {
                            once: true,
                        });
                    }),
                ]);
                assert.equal(response.status, 403);
                assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
            } finally {
                await writeFile(`${executable}.release`, "");
                await pending;
            }
        } finally {
            await service.close();
            if (originalPath === undefined) delete process.env.PATH;
            else process.env.PATH = originalPath;
        }
    });
});
