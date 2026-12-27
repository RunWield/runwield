import fs from "node:fs/promises";
import { join } from "node:path";

export const EMPTY_PROJECT_DIRECTORY_HEADER = "Empty Project";
export const EMPTY_PROJECT_DIRECTORY_WELCOME_BODY = "Describe what you want to build to start work in this folder.";
export const EMPTY_PROJECT_DIRECTORY_PROMPT_NOTE =
    "The Project folder is empty. Ask what the user wants to build if their request does not specify a goal.";
export const EMPTY_PROJECT_DIRECTORY_INIT_NOOP_BODY = "This Project is empty. Add files before running /init.";

export async function isEmptyProjectDirectory(folder: string): Promise<boolean> {
    try {
        for await (const entry of await fs.opendir(folder)) {
            if (entry.name.startsWith(".")) continue;
            const path = join(folder, entry.name);
            if (entry.isDirectory()) {
                if (!(await isEmptyProjectDirectory(path))) return false;
            } else if (!entry.isFile() || (await fs.lstat(path)).size > 0) {
                return false;
            }
        }
        return true;
    } catch {
        // A folder we could not inspect may contain existing work.
        return false;
    }
}
