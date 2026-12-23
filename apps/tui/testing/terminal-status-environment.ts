import { env, stdout } from "node:process";

export function readTerminalStatusReports(output: string): string[] {
    const start = "\x1b]7501;";
    const end = "\x1b\\";
    return output
        .split(start)
        .slice(1)
        .flatMap((field) => {
            const endIndex = field.indexOf(end);
            return endIndex < 0 ? [] : [start + field.slice(0, endIndex) + end];
        });
}

type GoldenFlag = "WLD_GOLDEN_TUI" | "WLD_GOLDEN_TUI_CHILD";

interface TerminalStatusEnvironment {
    isTTY?: boolean;
    golden?: GoldenFlag;
}

export async function withTerminalStatusEnvironment(
    run: () => void | Promise<void>,
    { isTTY = true, golden }: TerminalStatusEnvironment = {},
): Promise<void> {
    const tty = Object.getOwnPropertyDescriptor(stdout, "isTTY");
    const flags = ["WLD_GOLDEN_TUI", "WLD_GOLDEN_TUI_CHILD"] as const;
    const previous = flags.map((flag) => [flag, env[flag]] as const);
    try {
        Object.defineProperty(stdout, "isTTY", { configurable: true, value: isTTY });
        for (const flag of flags) {
            if (flag === golden) env[flag] = "";
            else delete env[flag];
        }
        await run();
    } finally {
        if (tty) Object.defineProperty(stdout, "isTTY", tty);
        else Reflect.deleteProperty(stdout, "isTTY");
        for (const [flag, value] of previous) {
            if (value === undefined) delete env[flag];
            else env[flag] = value;
        }
    }
}
