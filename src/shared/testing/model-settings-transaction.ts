/** Capture each publication of the real personal settings file in an isolated writer process. */
import { mock } from "bun:test";
import fs from "node:fs";
import process from "node:process";
import { resolve } from "node:path";
import { parse as parseJsonc, type JsonValue } from "@runwield/parsing/jsonc";

const [projectRoot, settingsPath] = process.argv.slice(2);
const commits: JsonValue[] = [];
const rename = fs.renameSync;
const write = fs.writeFileSync;

function record(path: Parameters<typeof fs.renameSync>[1]): void {
    if (typeof path === "string" && resolve(path) === resolve(settingsPath)) {
        commits.push(parseJsonc(fs.readFileSync(settingsPath, "utf8")));
    }
}

mock.module("node:fs", () => ({
    ...fs,
    default: fs,
    renameSync(from: fs.PathLike, to: fs.PathLike) {
        rename(from, to);
        record(to);
    },
    writeFileSync(...args: Parameters<typeof fs.writeFileSync>) {
        write(...args);
        if (typeof args[0] === "string") record(args[0]);
    },
}));

const { modelPreferences } = await import("@runwield/pi-ai/model-presets");
await modelPreferences.setDefaultModel(projectRoot, "paired-model", "paired-provider");
process.stdout.write(JSON.stringify(commits));
