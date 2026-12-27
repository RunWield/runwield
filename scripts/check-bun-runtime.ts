import { readFileSync } from "node:fs";
import { versions } from "node:process";

const BUN_PIN_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

/** Derive the supported semver range (^major.minor.0) from a pinned Bun version. */
export function supportedBunRangeFromPin(pin: string): string {
    const match = BUN_PIN_PATTERN.exec(pin);
    if (!match) {
        throw new Error("Expected one stable Bun version (major.minor.patch) in .bun-version.");
    }
    return `^${match[1]}.${match[2]}.0`;
}

/** Exact repository toolchain identity (separate from the supported local range). */
export function readPinnedBunVersion(path = new URL("../.bun-version", import.meta.url)): string {
    const pin = readFileSync(path, "utf8").replace(/\n+$/, "");
    if (!BUN_PIN_PATTERN.test(pin)) {
        throw new Error("Expected one stable Bun version (major.minor.patch) in .bun-version.");
    }
    return pin;
}

export const supportedBunRange = supportedBunRangeFromPin(readPinnedBunVersion());

export function requireSupportedBun(): void {
    const selected = readPinnedBunVersion();
    if (versions.bun === selected) return;
    const range = supportedBunRangeFromPin(selected);
    if (!versions.bun || !Bun.semver.satisfies(versions.bun, range)) {
        throw new Error(
            `RunWield uses Bun ${selected} from .bun-version and also supports ${range}; found ${versions.bun || "another runtime"}.`,
        );
    }
}

if (import.meta.main) requireSupportedBun();
