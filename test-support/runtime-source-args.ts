import { fileURLToPath } from "node:url";

const BUN_CONFIG = fileURLToPath(new URL("../tsconfig.json", import.meta.url));

/** Build Bun `run` arguments using the repository TypeScript configuration. */
export function bunRunArgs(...args: string[]): string[] {
    return ["run", "--no-install", "--tsconfig-override", BUN_CONFIG, ...args];
}

/** Build Bun `--eval` arguments using the repository TypeScript configuration. */
export function bunEvalArgs(code: string, ...args: string[]): string[] {
    return ["--no-install", "--tsconfig-override", BUN_CONFIG, "--eval", code, "[eval]", ...args];
}
