import process from "node:process";

/** Keep fixture code out of both sh and cmd parsing. */
export function setupCommand(source: string) {
    const encoded = Buffer.from(source).toString("base64");
    return `"${process.execPath}" -e "await import('data:text/javascript;base64,${encoded}')"`;
}

export const installDependency = setupCommand(`
    import { mkdirSync, appendFileSync } from 'node:fs';
    mkdirSync('.wld', { recursive: true });
    appendFileSync('.wld/dependency', 'installed\\n');
    console.log('installed');
`);

export const dependencyHook =
    "#!/bin/sh\nset -eu\ngrep -qx installed .wld/dependency\ngit rev-parse --absolute-git-dir > .wld/hook-git-dir\n";

export const unexpectedSetup = setupCommand(
    "import { writeFileSync } from 'node:fs'; writeFileSync('setup-must-not-run', ''); process.exit(7)",
);
