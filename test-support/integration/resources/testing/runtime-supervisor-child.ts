/** Real child-process failure scenarios. Never run inside the test runner. */
import process from "node:process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import { reportRuntimeTerminalState, superviseRuntime } from "@runwield/resources/runtime-supervisor";

const mode = process.argv[2];
if (process.platform === "linux" && ["abort", "worker-exhaustion", "tty-worker-exhaustion"].includes(mode)) {
    // Piped core collectors can ignore RLIMIT_CORE. Change only this intentional crash process.
    const { dlopen } = await import("bun:ffi");
    const libc = dlopen("libc.so.6", {
        prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
    });
    try {
        const PR_SET_DUMPABLE = 4;
        if (libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) !== 0) {
            throw new Error("Cannot disable core dumps in the native crash fixture");
        }
    } finally {
        libc.close();
    }
    console.error("Native crash fixture:", process.pid, readFileSync("/proc/sys/kernel/core_pattern", "utf8").trim());
}
if (mode === "worker-exhaustion" || mode === "supervisor-exhaustion" || mode === "tty-worker-exhaustion") {
    if (mode === "tty-worker-exhaustion") {
        reportRuntimeTerminalState(true);
        process.stdin.setRawMode(true);
        process.stdout.write("\x1b[?1049h\x1b[?2004h\x1b[?25l");
    }
    const descriptors: number[] = [];
    try {
        while (true) descriptors.push(openSync(process.platform === "win32" ? "NUL" : "/dev/null", "r"));
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EMFILE")) throw error;
    }
    try {
        if (mode === "supervisor-exhaustion") {
            process.exitCode = await superviseRuntime(process.execPath, ["--version"]);
        } else {
            // Pi can recover from a worker error. Start a worker directly so the supervisor sees the failure.
            await new Promise<void>((resolve, reject) => {
                const worker = new Worker(new URL("data:text/javascript,0"));
                worker.once("error", reject);
                worker.once("exit", () => resolve());
            });
        }
    } finally {
        for (const descriptor of descriptors) closeSync(descriptor);
    }
} else if (mode === "stdio") {
    for await (const chunk of process.stdin) process.stdout.write(chunk);
    process.stderr.write("child diagnostic\n");
} else if (mode === "resource-error") {
    console.log("attempt");
    throw Object.assign(new Error("Cannot start an operation"), { code: "EMFILE" });
} else if (mode === "abort") {
    process.abort();
} else if (mode === "recovered-resource") {
    console.error("EMFILE: recovered earlier");
    console.error("ordinary failure");
    process.exit(17);
} else if (mode === "large-stderr") {
    process.stderr.write("x".repeat(512_000), () => process.exit(17));
} else if (mode === "service" || mode === "service-resource-error") {
    const serviceLifetime = mode === "service-resource-error" ? 30_000 : 5000;
    const service = spawn(process.execPath, ["--eval", `setTimeout(() => {}, ${serviceLifetime})`], {
        stdio: ["ignore", "ignore", "inherit"],
        detached: true,
    });
    console.log(service.pid);
    service.unref();
    if (mode === "service-resource-error") {
        await new Promise<void>((resolve) => process.stderr.write("x".repeat(64_000), () => resolve()));
        while (!existsSync(process.argv[3])) await new Promise((resolve) => setTimeout(resolve, 5));
        process.stderr.write("\nfatal error: EMFILE: too many open files\n", () => process.exit(17));
    }
} else if (mode === "signal") {
    process.on("SIGTERM", () => process.exit(23));
    console.log("READY");
    setInterval(() => {}, 1000);
} else if (mode === "exit") {
    console.error("ordinary failure");
    process.exit(17);
} else {
    throw new Error(`Unknown supervisor fixture: ${mode}`);
}
