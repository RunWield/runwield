import { printCommandHelp } from "../help/index.ts";
import { printPlans, runPlansArchiveCommand, runPlansRestoreCommand } from "./archive.ts";
import { runPlansDeleteCommand } from "./delete.ts";
import { runPlansImportCommand } from "./import.ts";
import { parseStoreArgs } from "./local-store.ts";
import { runPlansPruneCommand } from "./prune.ts";
import { runPlansReadCommand } from "./read.ts";
import { runPlansReportCommand } from "./report.ts";

export async function runPlansCommand(argv: string[]): Promise<void> {
    const [subcommand, ...rest] = argv;
    switch (subcommand) {
        case "archive":
            return runPlansArchiveCommand(rest);
        case "restore":
            return runPlansRestoreCommand(rest);
        case "delete":
            return runPlansDeleteCommand(rest);
        case "import":
            return runPlansImportCommand(rest);
        case "prune":
            return runPlansPruneCommand(rest);
        case "read":
            return runPlansReadCommand(rest);
        case "report":
            return runPlansReportCommand(rest);
        case "doctor":
            return (await import("./doctor.ts")).runPlansDoctorCommand(rest);
        case "unlock":
            return (await import("./doctor.ts")).runPlansUnlockCommand(rest);
        case "ui": {
            const { SYSTEM_BROWSER_PORT } = await import("@runwield/resources/browser");
            return (await import("./ui.ts")).runPlansUiCommand(rest, { browser: SYSTEM_BROWSER_PORT });
        }
        case "share":
            return (await import("./share.ts")).runPlansShareCommand(rest);
        case "pull":
            return (await import("./pull.ts")).runPlansPullCommand(rest);
        case "push":
            return (await import("./push.ts")).runPlansPushCommand(rest);
        case "unshare":
            return (await import("./unshare.ts")).runPlansUnshareCommand(rest);
    }

    const parsed = parseStoreArgs(subcommand === "list" ? rest : argv, { boolean: ["archived"] });
    if (parsed.help) {
        printCommandHelp("plans");
        return;
    }
    if (parsed._.length) throw new Error(`Unknown Plans command: ${parsed._[0]}. Try wld plans --help.`);
    await printPlans(Boolean(parsed.archived));
}
