import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Run the command supplied to SSH in the fixture account, including its actual private CLI flag. */
export async function writeProjectIdentitySshFixture(bin: string, remoteHome: string, trace?: string): Promise<void> {
    const cli = fileURLToPath(new URL("../../../apps/cli/cli.ts", import.meta.url));
    await writeFile(
        join(remoteHome, "wld"),
        `#!/usr/bin/env python3
import os, sys
bun = ${JSON.stringify(process.execPath)}
os.execv(bun, [bun, ${JSON.stringify(cli)}, *sys.argv[1:]])
`,
        { mode: 0o700 },
    );
    await writeFile(
        join(bin, "ssh"),
        `#!/usr/bin/env python3
import json, os, subprocess, sys
request = sys.stdin.readline()
trace = ${JSON.stringify(trace ?? "")}
if trace:
    with open(trace, 'a') as log:
        log.write(json.dumps({'ssh': sys.argv[1:4], **json.loads(request)}) + '\\n')
home = ${JSON.stringify(remoteHome)}
env = dict(os.environ, HOME=home, WLD_TEST_SANDBOX_HOME=home, MNEMOTECA_DB_PATH=os.path.join(home, 'mnemoteca.db'))
result = subprocess.run(['/bin/sh', '-c', sys.argv[4]], input=request, text=True, env=env)
sys.exit(result.returncode)
`,
        { mode: 0o700 },
    );
}
