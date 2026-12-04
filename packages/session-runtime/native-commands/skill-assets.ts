import { join } from "node:path";
import { createBundledAssetDirectory } from "@runwield/bundled-assets";
import { getHomeDir } from "@runwield/resources/home";
import { RUNWIELD_SOURCE_ROOT } from "../../../runtime-root.ts";

export const SKILLS_DIR = join(RUNWIELD_SOURCE_ROOT, "skills");

export const bundledSkills = createBundledAssetDirectory(SKILLS_DIR, () => {
    const homeDir = getHomeDir();
    return homeDir ? join(homeDir, ".wld", "bundled-skills") : null;
});
