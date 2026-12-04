/** Shared real-filesystem assertions for Deno's isolated suite and Bun/Node qualification. */
import { deepStrictEqual, equal, ok, throws } from "node:assert/strict";
import {
    chmodSync,
    closeSync,
    existsSync,
    fstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform, umask } from "node:process";
import { replaceTextAtomically } from "@runwield/resources/fs";
import { ensurePrivateDir, writeJsonAtomically, writeTextAtomically } from "../private-json-file.ts";

export const privateJsonFileCases = [
    {
        name: "private JSON creates nested directories and preserves Unicode and formatting",
        run(root: string) {
            const directory = join(root, "nested", "private");
            const path = join(directory, "manifest.json");
            const value = { title: "Session — 日本語 🐈", generation: 1, segments: ["α", "β"] };
            writeJsonAtomically(path, value);
            equal(readFileSync(path, "utf8"), `${JSON.stringify(value, null, 2)}\n`);
            deepStrictEqual(readdirSync(directory), ["manifest.json"]);
            if (platform !== "win32") {
                equal(statSync(directory).mode & 0o777, 0o700);
                equal(statSync(join(root, "nested")).mode & 0o777, 0o700);
                equal(statSync(path).mode & 0o777, 0o600);
            }
        },
    },
    {
        name: "private directories tighten an existing directory without removing its contents",
        run(root: string) {
            const directory = join(root, "existing");
            mkdirSync(directory);
            chmodSync(directory, 0o755);
            writeFileSync(join(directory, "keep"), "keep");
            ensurePrivateDir(directory);
            equal(readFileSync(join(directory, "keep"), "utf8"), "keep");
            if (platform !== "win32") equal(statSync(directory).mode & 0o777, 0o700);
        },
    },
    {
        name: "private JSON replaces the inode and preserves readers of the previous document",
        run(root: string) {
            const path = join(root, "manifest 日本語 🐈.json");
            writeJsonAtomically(path, { generation: 1 });
            chmodSync(path, 0o644);
            const previous = openSync(path, "r");
            try {
                const before = fstatSync(previous);
                const value = { generation: 2, payload: "é🦀".repeat(100_000) };
                writeJsonAtomically(path, value);
                deepStrictEqual(JSON.parse(readFileSync(path, "utf8")), value);
                equal(readFileSync(previous, "utf8"), '{\n  "generation": 1\n}\n');
                if (platform !== "win32") {
                    ok(statSync(path).ino !== before.ino);
                    equal(statSync(path).mode & 0o777, 0o600);
                }
                deepStrictEqual(readdirSync(root), ["manifest 日本語 🐈.json"]);
            } finally {
                closeSync(previous);
            }
        },
    },
    {
        name: "private JSON leaves the existing document intact when serialization fails",
        run(root: string) {
            const path = join(root, "manifest.json");
            writeJsonAtomically(path, { generation: 1 });
            const before = readFileSync(path, "utf8");
            throws(() => writeJsonAtomically(path, { unsupported: 1n }), TypeError);
            equal(readFileSync(path, "utf8"), before);
            deepStrictEqual(readdirSync(root), ["manifest.json"]);
        },
    },
    {
        name: "private JSON propagates filesystem errors without replacing a directory",
        run(root: string) {
            const path = join(root, "manifest.json");
            mkdirSync(path);
            writeFileSync(join(path, "keep"), "keep");
            throws(() => writeJsonAtomically(path, { generation: 1 }));
            equal(readFileSync(join(path, "keep"), "utf8"), "keep");
            // Like the previous storage writer, a failed rename retains its private
            // temporary document. Do not claim failed-write cleanup was migrated.
            const temporary = readdirSync(root).filter((name) => name.startsWith("manifest.json.tmp-"));
            equal(temporary.length, 1);
            deepStrictEqual(JSON.parse(readFileSync(join(root, temporary[0]), "utf8")), { generation: 1 });
            if (platform !== "win32") equal(statSync(join(root, temporary[0])).mode & 0o777, 0o600);
        },
    },
    {
        name: "private text honors a restrictive umask on replacement and preserves failed bytes",
        run(root: string) {
            if (platform === "win32") return;
            const path = join(root, "private");
            const targetDirectory = join(root, "occupied");
            mkdirSync(targetDirectory);
            writeTextAtomically(path, "prior");
            const text = new TextEncoder().encode("new bytes — 日本語");
            const previous = umask(0o200);
            try {
                writeTextAtomically(path, text);
                throws(() => writeTextAtomically(targetDirectory, text));
            } finally {
                umask(previous);
            }
            const temporary = readdirSync(root).filter((name) => name.startsWith("occupied.tmp-"));
            equal(temporary.length, 1);
            for (const written of [path, join(root, temporary[0])]) {
                equal(readFileSync(written, "utf8"), "new bytes — 日本語");
                equal(statSync(written).mode & 0o777, 0o400);
            }
            ok(statSync(targetDirectory).isDirectory());
        },
    },
    {
        name: "caller-mode replacement removes its temporary text when rename fails",
        run(root: string) {
            const path = join(root, "settings.json");
            mkdirSync(path);
            writeFileSync(join(path, "keep"), "keep");
            throws(() => replaceTextAtomically(path, "replacement", 0o600));
            equal(readFileSync(join(path, "keep"), "utf8"), "keep");
            deepStrictEqual(readdirSync(root), ["settings.json"]);
        },
    },
    {
        name: "caller-mode replacement honors the supplied mode and leaves its directory permissions intact",
        run(root: string) {
            const path = join(root, "settings.json");
            writeFileSync(path, "old");
            const previous = openSync(path, "r");
            try {
                if (platform === "win32") {
                    replaceTextAtomically(path, "new — 🐈", 0o640);
                } else {
                    chmodSync(root, 0o750);
                    const originalUmask = umask(0o077);
                    try {
                        replaceTextAtomically(path, "new — 🐈", 0o640);
                    } finally {
                        umask(originalUmask);
                    }
                    equal(statSync(root).mode & 0o777, 0o750);
                    equal(statSync(path).mode & 0o777, 0o640);
                }
                equal(readFileSync(previous, "utf8"), "old");
                equal(readFileSync(path, "utf8"), "new — 🐈");
                deepStrictEqual(readdirSync(root), ["settings.json"]);
            } finally {
                closeSync(previous);
            }
        },
    },
    {
        name: "private directory creation rejects a file without damaging it",
        run(root: string) {
            const path = join(root, "occupied");
            writeFileSync(path, "keep");
            throws(() => ensurePrivateDir(path));
            equal(readFileSync(path, "utf8"), "keep");
            ok(existsSync(path));
        },
    },
];

export function runPrivateJsonFileCase(testCase: (typeof privateJsonFileCases)[number]): void {
    const root = mkdtempSync(join(tmpdir(), "runwield-private-json-"));
    try {
        testCase.run(root);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}
