import { readdir } from "node:fs/promises";

export const EMPTY_PROJECT_DIRECTORY_HEADER = "Empty Project";
export const EMPTY_PROJECT_DIRECTORY_WELCOME_BODY = "Describe what you want to build to start work in this folder.";
export const EMPTY_PROJECT_DIRECTORY_PROMPT_NOTE =
    "The Project folder is empty. Ask what the user wants to build if their request does not specify a goal.";
export const EMPTY_PROJECT_DIRECTORY_INIT_NOOP_BODY = "This Project is empty. Add files before running /init.";

const generatedEntries = new Set([".git", ".wld", ".DS_Store"]);

export async function isEmptyProjectDirectory(folder: string): Promise<boolean> {
    return (await readdir(folder)).every((name) => generatedEntries.has(name));
}
