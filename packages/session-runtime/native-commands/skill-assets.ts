import { join } from "node:path";
import { createBundledAssetDirectory } from "@runwield/bundled-assets";
import { getHomeDir } from "@runwield/resources/home";
import { SKILLS_DIR } from "@runwield/bundled-assets/catalog";

export const bundledSkills = createBundledAssetDirectory(SKILLS_DIR, () => {
    const homeDir = getHomeDir();
    return homeDir ? join(homeDir, ".wld", "bundled-skills") : null;
});
