import { spawnNativeProcess } from "@runwield/resources/process";
import { getCwd, getHomeDir } from "../../../../src/constants.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../src/testing/assertions.ts";
import { parseRemoteInteractiveConfig } from "../../../tui/remote-view-entry.ts";

import process from "node:process";

async function privateEntry(args: string[], input?: string, env?: Record<string, string>) {
    const child = spawnNativeProcess(process.execPath, {
        cwd: getCwd(),
        args: ["run", "apps/cli/cli.ts", ...args],
        env,
        stdin: input === undefined ? "null" : "piped",
        stdout: "piped",
        stderr: "piped",
    });
    if (input !== undefined) {
        const writer = child.stdin.getWriter();
        await writer.write(new TextEncoder().encode(input));
        await writer.close();
    }
    const [result, stdout, stderr] = await Promise.all([
        child.status,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
    ]);
    return {
        code: result.code,
        stdout,
        stderr,
    };
}

test("remote preflight runs before ordinary CLI startup", async () => {
    const result = await privateEntry(["--remote-preflight"]);
    if (result.code === 0) {
        const identity = JSON.parse(result.stdout);
        assertEquals(typeof identity.buildId, "string");
        assertEquals(identity.buildId.length, 64);
        assertEquals(Number.isInteger(identity.protocol), true);
        assertEquals(typeof identity.version, "string");
    } else {
        // Source checkouts have no generated build identity and must not
        // present themselves as a deployable remote artifact.
        assertStringIncludes(result.stderr, "build-identity.js");
        assertEquals(result.stdout, "");
    }
    assertEquals(result.stderr.includes("Unknown option"), false);
});

test("remote view rejects malformed configuration before terminal or registry startup", async () => {
    const result = await privateEntry(["--remote-view"], "{}\n");
    assertEquals(result.code, 1);
    assertStringIncludes(result.stderr, "Invalid remote view host");
    assertEquals(result.stdout, "");
    assertEquals(result.stderr.includes("Unknown option"), false);
});

test("remote view rejects an unfinished input header", async () => {
    const result = await privateEntry(["--remote-view"], '{"host":"server"}');
    assertEquals(result.code, 1);
    assertStringIncludes(result.stderr, "configuration is missing or incomplete");
});

test("a shell Plan Store requires both settings and rejects a path without a mount", async () => {
    const cwd = getCwd();
    const missingOwner = await privateEntry(["wr", "list"], undefined, { WLD_PERSONAL_STORE_ROOT: cwd });
    assertEquals(missingOwner.code, 1);
    assertStringIncludes(missingOwner.stderr, "WLD_PERSONAL_STORE_OWNER");
    assertEquals(missingOwner.stdout, "");

    if (process.platform === "linux") {
        const directory = await mkdtemp(join(getHomeDir(), "detached-plan-store-"));
        try {
            const detached = await privateEntry(["wr", "list"], undefined, {
                WLD_PERSONAL_STORE_ROOT: directory,
                WLD_PERSONAL_STORE_OWNER: "/laptop/account",
            });
            assertEquals(detached.code, 1);
            assertStringIncludes(detached.stderr, "path is not mounted");
            assertEquals(detached.stdout, "");
        } finally {
            await rm(directory, { recursive: true });
        }
    }
});

test("remote bootstrap rejects invalid control identity, cwd, and mount roots", async () => {
    const config = {
        review: { socketPath: `/tmp/wld-remote-${"a".repeat(32)}/review.sock`, origin: "http://127.0.0.1:43127" },
        connection: { port: 1234, credential: "a".repeat(64) },
        cwd: "/remote/project",
        resources: {
            globalRoot: "/private/verified-mount",
            personalOwner: { kind: "managed-remote", identity: "/laptop" },
        },
        memoryCollection: "project@host-1234",
        view: { host: "host", cwd: "/remote/project", status: "Connected", trust: "Trusted", readiness: "Ready" },
    };
    assertEquals(await parseRemoteInteractiveConfig(JSON.stringify(config)), config);
    for (const invalid of [
        { ...config, connection: { port: 0, credential: config.connection.credential } },
        { ...config, connection: { port: 65536, credential: config.connection.credential } },
        { ...config, connection: { port: 1234, credential: "not-a-credential" } },
        { ...config, memoryCollection: "" },
        { ...config, cwd: "relative" },
        { ...config, cwd: "/another/project" },
        { ...config, resources: { globalRoot: "relative-mount" } },
    ]) {
        await assertRejects(
            () => parseRemoteInteractiveConfig(JSON.stringify(invalid)),
            Error,
            "Invalid remote interactive configuration",
        );
    }
});

test("remote bootstrap rejects missing or unsafe review transport before TUI startup", async () => {
    const config = {
        connection: { port: 1234, credential: "a".repeat(64) },
        cwd: "/remote/project",
        resources: {
            globalRoot: "/private/verified-mount",
            personalOwner: { kind: "managed-remote", identity: "/laptop" },
        },
        memoryCollection: "project@host-1234",
        view: { host: "host", cwd: "/remote/project", status: "Connected", trust: "Trusted", readiness: "Ready" },
    };
    const valid = { socketPath: `/tmp/wld-remote-${"a".repeat(32)}/review.sock`, origin: "http://127.0.0.1:43127" };
    for (const review of [
        undefined,
        null,
        { ...valid, socketPath: "/tmp/another-owner/review.sock" },
        { ...valid, socketPath: valid.socketPath + "\0" },
        { ...valid, origin: "https://example.com" },
        { ...valid, origin: "http://127.0.0.1:0" },
        { ...valid, origin: "http://127.0.0.1:65536" },
    ]) {
        await assertRejects(() => parseRemoteInteractiveConfig(JSON.stringify({ ...config, review })), Error);
    }
});
