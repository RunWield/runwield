import { getCwd } from "@runwield/resources/home";

export function currentWorkspaceCwd(): string {
    return getCwd();
}
