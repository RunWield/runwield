import { captureForegroundProcess } from "@runwield/resources/process";
import { equal, match } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kill, pid, platform } from "node:process";
import { test } from "node:test";
import { spawnClaudeCliProcess } from "./process.ts";

test(
    "Claude CLI preserves the command exit status when macOS group cleanup is delayed",
    {
        skip: platform !== "darwin",
        timeout: 15_000,
    },
    async () => {
        const cwd = await mkdtemp(join(tmpdir(), "runwield-claude-process-test-"));
        try {
            await writeFile(join(cwd, "claude"), "#!/bin/sh\ncat >/dev/null\nexit 17\n", { mode: 0o700 });
            const child = spawnClaudeCliProcess(
                {
                    command: "claude",
                    args: [],
                    promptFilePath: join(cwd, "prompt"),
                    env: { PATH: `${cwd}:/usr/bin:/bin` },
                },
                cwd,
            );
            let stoppedOwner: number | undefined;
            let resumeTimer: ReturnType<typeof setTimeout> | undefined;
            const resumeCleanup = () => {
                if (stoppedOwner === undefined) return;
                kill(stoppedOwner, "SIGCONT");
                stoppedOwner = undefined;
            };
            try {
                const owner = await captureForegroundProcess("/usr/bin/pgrep", {
                    args: ["-P", String(pid), "-f", "runwield-foreground-cleanup"],
                    cwd,
                });
                equal(owner.code, 0);
                const ownerPid = new TextDecoder().decode(owner.stdout).trim();
                match(ownerPid, /^[1-9]\d+$/);
                kill(Number(ownerPid), "SIGSTOP");
                stoppedOwner = Number(ownerPid);
                await child.closeInput();
                await new Response(child.stdout).text();
                const result = child.waitForExitAfterStreamClosed();
                // Let the two-second stream grace expire before the cleanup owner can finish.
                resumeTimer = setTimeout(resumeCleanup, 2_500);
                equal((await result)?.code, 17);
            } finally {
                clearTimeout(resumeTimer);
                resumeCleanup();
                child.kill();
                await child.completed;
            }
        } finally {
            await rm(cwd, { recursive: true });
        }
    },
);
