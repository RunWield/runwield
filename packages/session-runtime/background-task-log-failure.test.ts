import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { deepStrictEqual as assertEquals, match, ok as assert } from "node:assert/strict";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { HostedSession } from "@runwield/session-runtime/host";

test("an unwritable log location fails before spawning and frees the slot", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    const id = crypto.randomUUID();
    const blocked = join(getHomeDir(), ".wld", "sessions", "local", id);
    await fsMkdir(join(getHomeDir(), ".wld", "sessions", "local"), { recursive: true });
    await fsWriteFile(blocked, "not a directory");
    const session = new HostedSession({ id, cwd });
    try {
        const status = await session.backgroundTasks.wait(
            session.backgroundTasks.startShell({ command: "echo should-not-run", cwd }).task_id,
        );
        assert(status.kind === "shell");
        assertEquals(status.state, "failed");
        match(status.error ?? "", /Task failed/);
        assertEquals(session.backgroundTasks.activeCount, 0);
    } finally {
        await session.backgroundTasks.cancelAllAndSuppress();
        await fsRm(blocked);
        await fsRm(cwd, { recursive: true });
    }
});
