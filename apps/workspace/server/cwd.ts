import { getCwd } from "../../../src/constants.ts";

export function currentWorkspaceCwd(): string {
    return getCwd();
}
