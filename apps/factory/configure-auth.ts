/** Copy one explicitly selected provider into the personal Factory namespace. */
import { readFile } from "node:fs/promises";
import { getHomeDir } from "@runwield/resources/home";
import { join } from "node:path";
import type { JsonRecord } from "@runwield/parsing/jsonc";

async function main(): Promise<void> {
    const [provider = "openai", path = join(getHomeDir(), ".wld", "auth.json")] = process.argv.slice(2);
    const auth: JsonRecord = JSON.parse(await readFile(path, "utf8"));
    const credential = auth[provider];
    if (!credential || typeof credential !== "object" || Array.isArray(credential)) {
        throw new Error(`No saved credential for provider ${provider}`);
    }
    const namespace = process.env.FACTORY_NAMESPACE || "runwield-personal";
    const manifest = {
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: "factory-model-auth", namespace },
        type: "Opaque",
        data: { "auth.json": Buffer.from(JSON.stringify({ [provider]: credential })).toString("base64") },
    };
    // Server-side apply keeps credentials out of the last-applied annotation.
    const child = Bun.spawn(["kubectl", "apply", "--server-side", "--field-manager=runwield-factory", "-f", "-"], {
        stdin: new Blob([JSON.stringify(manifest)]),
        stdout: "inherit",
        stderr: "inherit",
    });
    if (await child.exited) throw new Error("Factory credential provisioning failed");
}

if (import.meta.main) await main();
