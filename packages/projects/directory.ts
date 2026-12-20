import { realpathSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { getCwd, getHomeDir } from "@runwield/resources/home";

export interface DirectoryInspection {
    enteredRoot: string;
    canonicalRoot: string;
    classified: boolean;
}

function canonical(root: string): string {
    try {
        return realpathSync(root);
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        const parent = dirname(root);
        if (root === parent) return root;
        return join(canonical(parent), root.slice(parent.length));
    }
}

function inspect(folder: string): DirectoryInspection {
    const enteredRoot = resolve(getCwd(), folder);
    const canonicalRoot = canonical(enteredRoot);
    const home = getHomeDir();
    const system = [
        "bin",
        "boot",
        "dev",
        "etc",
        "home",
        "lib",
        "lib64",
        "opt",
        "proc",
        "root",
        "run",
        "sbin",
        "srv",
        "sys",
        "tmp",
        "usr",
        "var",
        "private",
        "private/etc",
        "private/var",
        "private/tmp",
        "System",
        "Library",
        "Applications",
        "Users",
        "Windows",
        "Program Files",
        "Program Files (x86)",
        "ProgramData",
    ];
    const classified = [enteredRoot, canonicalRoot].some((path) => {
        const root = parse(path).root;
        return [home, canonical(home), root, ...system.map((name) => join(root, name))].some((candidate) =>
            process.platform === "win32" ? candidate.toLowerCase() === path.toLowerCase() : candidate === path,
        );
    });
    return { enteredRoot, canonicalRoot, classified };
}

export const directory = {
    inspect,
    inspectMissingManaged: inspect,
    warning: "System or home folder detected. Continue?",
};
