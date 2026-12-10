import type { ArtifactMetadata } from "./build-metadata.ts";
import type { PublishedAsset } from "./release-assets.ts";
import { captureScriptProcess } from "./script-process.ts";
import { test } from "node:test";
import {
    copyFile as fsCopyFile,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readdir as fsReaddir,
    readFile as fsReadFile,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { assertEquals, assertRejects } from "../test-support/assertions.ts";
import { join } from "node:path";
import { prepareReleaseAssets } from "./release-assets.ts";
import { sha256File } from "./build-metadata.ts";

type ArchiveTargetMap = Record<string, ArtifactMetadata["target"] | undefined>;

// Publication contract: four Unix architectures, both archive encodings and
// checksums, shared schema/manifest, with documentation only on Stable.
function expectedUploadFiles(tag: string): string[] {
    const archives = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"].flatMap((target) =>
        ["tar.gz", "tar.zst"].map((extension) => `wld-${tag}-${target}.${extension}`),
    );
    if (!tag.includes("-rc.")) archives.push(`runwield-docs-${tag}.tar.gz`);
    return ["config.schema.json", "SHA256SUMS", ...archives.flatMap((name) => [name, `${name}.sha256`])];
}

async function fixture(tag: string = "v1.2.3") {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
    const input = join(root, "input");
    await fsMkdir(input);
    const names = expectedUploadFiles(tag);
    for (const name of names.filter((name) => !name.endsWith(".sha256") && name !== "SHA256SUMS")) {
        if (/-(darwin-(arm64|x64)|linux-(arm64|x64))\.tar\.gz$/.test(name)) {
            const suffix = name.slice(`wld-${tag}-`.length, -".tar.gz".length);
            const archiveTargets: ArchiveTargetMap = {
                "darwin-arm64": "aarch64-apple-darwin",
                "darwin-x64": "x86_64-apple-darwin",
                "linux-arm64": "aarch64-unknown-linux-gnu",
                "linux-x64": "x86_64-unknown-linux-gnu",
            };
            const target = archiveTargets[suffix];
            const stage = join(root, `stage-${suffix}`);
            await fsMkdir(stage);
            const binary = new TextEncoder().encode(name);
            await fsWriteFile(join(stage, "wld"), binary);
            const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", binary)))
                .map((byte) => byte.toString(16).padStart(2, "0"))
                .join("");
            await fsWriteFile(
                join(stage, "wld.build.json"),
                JSON.stringify({
                    schema: 1,
                    protocol: 1,
                    buildId: "a".repeat(64),
                    target,
                    version: tag,
                    sha256,
                }),
            );
            await fsCopyFile(new URL("../LICENSE", import.meta.url), join(stage, "LICENSE"));
            const result = await captureScriptProcess("tar", {
                args: ["-czf", join(input, name), "-C", stage, "wld", "wld.build.json", "LICENSE"],
            });
            if (!result.success) throw new Error("Could not create test archive");
        } else await fsWriteFile(join(input, name), name);
        const bytes = await fsReadFile(join(input, name));
        if (names.includes(`${name}.sha256`)) {
            const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
                .map((byte) => byte.toString(16).padStart(2, "0"))
                .join("");
            await fsWriteFile(join(input, `${name}.sha256`), `${digest}  ${name}\n`);
        }
    }
    return { root, input, tag, output: join(root, "output") };
}

test("release assets exclude incidental package JSON and produce a unique flat set", async () => {
    const f = await fixture();
    try {
        await fsMkdir(join(f.input, "other"));
        await fsWriteFile(join(f.input, "package.json"), "{}");
        await fsWriteFile(join(f.input, `wld-${f.tag}-windows-x64.zip`), "not part of new publication");
        await fsWriteFile(join(f.input, "other/package.json"), "{}");
        await prepareReleaseAssets(f.input, f.output, f.tag);
        const names = Array.fromAsync(await fsReaddir(f.output, { withFileTypes: true }), (entry) => entry.name);
        assertEquals((await names).sort(), expectedUploadFiles(f.tag).sort());
    } finally {
        await fsRm(f.root, { recursive: true });
    }
});

for (const failure of ["duplicate", "missing", "corrupt", "unsafe checksum", "published checksum"]) {
    test(`release assets reject ${failure} before staging publication`, async () => {
        const f = await fixture();
        try {
            const name = `wld-${f.tag}-darwin-arm64.tar.gz`;
            if (failure === "duplicate") {
                await fsMkdir(join(f.input, "other"));
                await fsCopyFile(join(f.input, name), join(f.input, "other", name));
            } else if (failure === "missing") await fsRm(join(f.input, name));
            else if (failure === "corrupt") await fsWriteFile(join(f.input, name), "changed");
            else if (failure === "unsafe checksum") {
                await fsWriteFile(join(f.input, `${name}.sha256`), `${"a".repeat(64)}  ../escape\n`);
            } else await fsWriteFile(join(f.input, "SHA256SUMS"), `${"a".repeat(64)}  ${name}\n`);
            const metadata = join(f.root, "published.json");
            await fsWriteFile(metadata, JSON.stringify({ assets: [] }));
            await assertRejects(
                () =>
                    prepareReleaseAssets(
                        f.input,
                        f.output,
                        f.tag,
                        failure === "published checksum",
                        failure === "published checksum" ? metadata : "",
                    ),
                Error,
                failure === "published checksum" ? "Published SHA256SUMS" : "",
            );
            assertEquals(
                await fsStat(f.output)
                    .then(() => true)
                    .catch(() => false),
                false,
            );
        } finally {
            await fsRm(f.root, { recursive: true });
        }
    });
}

for (const corruptMetadata of [false, true]) {
    test(`published release recovery ${corruptMetadata ? "rejects a changed schema" : "preserves every checked byte"}`, async () => {
        const f = await fixture();
        try {
            await prepareReleaseAssets(f.input, f.output, f.tag);
            const assets: PublishedAsset[] = [];
            for (const name of expectedUploadFiles(f.tag)) {
                const bytes = await fsReadFile(join(f.output, name));
                const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
                    .map((byte) => byte.toString(16).padStart(2, "0"))
                    .join("");
                assets.push({ name, digest: `sha256:${digest}` });
            }
            const metadata = join(f.root, "published.json");
            await fsWriteFile(metadata, JSON.stringify({ assets }));
            const recovered = join(f.root, "recovered");
            if (corruptMetadata) {
                await fsWriteFile(join(f.output, "config.schema.json"), "changed");
                await assertRejects(
                    () => prepareReleaseAssets(f.output, recovered, f.tag, true, metadata),
                    Error,
                    "digest",
                );
            } else {
                await prepareReleaseAssets(f.output, recovered, f.tag, true, metadata);
                for (const name of expectedUploadFiles(f.tag)) {
                    assertEquals(await fsReadFile(join(recovered, name)), await fsReadFile(join(f.output, name)));
                }
            }
        } finally {
            await fsRm(f.root, { recursive: true });
        }
    });
}

for (const field of ["buildId", "version"]) {
    test(`release publication rejects a GNU runtime with a different launcher ${field}`, async () => {
        const f = await fixture();
        try {
            const name = `wld-${f.tag}-linux-x64.tar.gz`;
            const stage = join(f.root, "stage-linux-x64");
            const metadataPath = join(stage, "wld.build.json");
            const metadata = JSON.parse(await fsReadFile(metadataPath, "utf8"));
            metadata[field] = field === "buildId" ? "b".repeat(64) : "v9.8.7";
            await fsWriteFile(metadataPath, JSON.stringify(metadata));
            await fsCopyFile(new URL("../LICENSE", import.meta.url), join(stage, "LICENSE"));
            const result = await captureScriptProcess("tar", {
                args: ["-czf", join(f.input, name), "-C", stage, "wld", "wld.build.json", "LICENSE"],
            });
            if (!result.success) throw new Error("Could not create test archive");
            const digest = Array.from(
                new Uint8Array(await crypto.subtle.digest("SHA-256", await fsReadFile(join(f.input, name)))),
            )
                .map((byte) => byte.toString(16).padStart(2, "0"))
                .join("");
            await fsWriteFile(join(f.input, `${name}.sha256`), `${digest}  ${name}\n`);
            await assertRejects(() => prepareReleaseAssets(f.input, f.output, f.tag), Error, "does not match launcher");
        } finally {
            await fsRm(f.root, { recursive: true });
        }
    });
}

test("published release recovery requires independent asset digests", async () => {
    const f = await fixture();
    try {
        await prepareReleaseAssets(f.input, f.output, f.tag);
        await assertRejects(
            () => prepareReleaseAssets(f.output, join(f.root, "recovered"), f.tag, true),
            Error,
            "requires GitHub asset digests",
        );
    } finally {
        await fsRm(f.root, { recursive: true });
    }
});

test("Candidate publication does not need or stage docs assets", async () => {
    const f = await fixture("v1.2.3-rc.1");
    try {
        await fsWriteFile(join(f.input, `runwield-docs-${f.tag}.tar.gz`), "incidental docs");
        await prepareReleaseAssets(f.input, f.output, f.tag);
        assertEquals((await fsReaddir(f.output)).sort(), expectedUploadFiles(f.tag).sort());
    } finally {
        await fsRm(f.root, { recursive: true });
    }
});

for (const suffixes of [[".tar.gz"], [".tar.gz.sha256"], [".tar.gz", ".tar.gz.sha256"]]) {
    test(`new Stable publication rejects missing docs assets: ${suffixes.join(" and ")}`, async () => {
        const f = await fixture();
        try {
            for (const suffix of suffixes) await fsRm(join(f.input, `runwield-docs-${f.tag}${suffix}`));
            const name = `runwield-docs-${f.tag}${suffixes[0]}`;
            await assertRejects(() => prepareReleaseAssets(f.input, f.output, f.tag), Error, `Expected one ${name}`);
            assertEquals(
                await fsStat(f.output)
                    .then(() => true)
                    .catch(() => false),
                false,
            );
        } finally {
            await fsRm(f.root, { recursive: true });
        }
    });
}

test("Stable SHA256SUMS covers all archives including the docs archive", async () => {
    const f = await fixture();
    try {
        await prepareReleaseAssets(f.input, f.output, f.tag);
        const sums = (await fsReadFile(join(f.output, "SHA256SUMS"), "utf8")).trim().split("\n").sort();
        const checksums = await Promise.all(
            expectedUploadFiles(f.tag)
                .filter((name) => name.endsWith(".sha256"))
                .map(async (name) => (await fsReadFile(join(f.output, name), "utf8")).trim()),
        );
        const docs = `runwield-docs-${f.tag}.tar.gz`;
        assertEquals(sums, checksums.sort());
        assertEquals(sums.includes(`${await sha256File(join(f.output, docs))}  ${docs}`), true);
    } finally {
        await fsRm(f.root, { recursive: true });
    }
});

test("Stable publication rejects a corrupt docs archive before staging", async () => {
    const f = await fixture();
    try {
        const name = `runwield-docs-${f.tag}.tar.gz`;
        await fsWriteFile(join(f.input, name), "changed docs");
        await assertRejects(
            () => prepareReleaseAssets(f.input, f.output, f.tag),
            Error,
            `Release checksum mismatch: ${name}.sha256`,
        );
        assertEquals(
            await fsStat(f.output)
                .then(() => true)
                .catch(() => false),
            false,
        );
    } finally {
        await fsRm(f.root, { recursive: true });
    }
});

async function legacyFixture() {
    const f = await fixture();
    for (const suffix of [".tar.gz", ".tar.gz.sha256"]) {
        await fsRm(join(f.input, `runwield-docs-${f.tag}${suffix}`));
    }
    const names = await fsReaddir(f.input);
    const sums = await Promise.all(
        names
            .filter((name) => name.endsWith(".sha256"))
            .map(async (name) => (await fsReadFile(join(f.input, name), "utf8")).trim()),
    );
    await fsWriteFile(join(f.input, "SHA256SUMS"), `${sums.join("\n")}\n`);
    const assets: PublishedAsset[] = [];
    for (const name of [...names, "SHA256SUMS"]) {
        assets.push({ name, digest: `sha256:${await sha256File(join(f.input, name))}` });
    }
    const metadata = join(f.root, "published.json");
    await fsWriteFile(metadata, JSON.stringify({ assets }));
    return { ...f, metadata, assets };
}

for (const missing of [false, true]) {
    test(`published recovery retains original Windows bytes and rejects missing files: ${missing}`, async () => {
        const f = await legacyFixture();
        try {
            const name = `wld-${f.tag}-windows-x64.zip`;
            const path = join(f.input, name);
            await fsWriteFile(path, "original Windows package");
            const sum = `${await sha256File(path)}  ${name}\n`;
            await fsWriteFile(`${path}.sha256`, sum);
            const previousSums = await fsReadFile(join(f.input, "SHA256SUMS"), "utf8");
            await fsWriteFile(join(f.input, "SHA256SUMS"), previousSums + sum);
            const names = await fsReaddir(f.input);
            const assets: PublishedAsset[] = [];
            for (const file of names) {
                assets.push({ name: file, digest: `sha256:${await sha256File(join(f.input, file))}` });
            }
            await fsWriteFile(f.metadata, JSON.stringify({ assets }));
            if (missing) {
                await fsRm(path);
                await assertRejects(
                    () => prepareReleaseAssets(f.input, f.output, f.tag, true, f.metadata),
                    Error,
                    `Expected one ${name}; found 0`,
                );
            } else {
                await prepareReleaseAssets(f.input, f.output, f.tag, true, f.metadata);
                assertEquals(await fsReadFile(join(f.output, name)), await fsReadFile(path));
                assertEquals(await fsReadFile(join(f.output, "SHA256SUMS"), "utf8"), previousSums + sum);
            }
        } finally {
            await fsRm(f.root, { recursive: true });
        }
    });
}

test("published legacy Stable recovery preserves a release with neither docs asset in metadata", async () => {
    const f = await legacyFixture();
    try {
        await prepareReleaseAssets(f.input, f.output, f.tag, true, f.metadata);
        assertEquals((await fsReaddir(f.output)).sort(), f.assets.map((asset) => asset.name).sort());
        for (const { name } of f.assets) {
            assertEquals(await fsReadFile(join(f.output, name)), await fsReadFile(join(f.input, name)));
        }
    } finally {
        await fsRm(f.root, { recursive: true });
    }
});

for (const suffix of [".tar.gz", ".tar.gz.sha256"]) {
    test(`published Stable recovery rejects metadata with only the docs ${suffix} asset`, async () => {
        const f = await legacyFixture();
        try {
            // The local files and SHA256SUMS form a valid legacy release. Partial
            // GitHub metadata must not silently select that legacy contract.
            f.assets.push({ name: `runwield-docs-${f.tag}${suffix}`, digest: `sha256:${"a".repeat(64)}` });
            await fsWriteFile(f.metadata, JSON.stringify({ assets: f.assets }));
            await assertRejects(
                () => prepareReleaseAssets(f.input, f.output, f.tag, true, f.metadata),
                Error,
                "incomplete docs asset set",
            );
            assertEquals(
                await fsStat(f.output)
                    .then(() => true)
                    .catch(() => false),
                false,
            );
        } finally {
            await fsRm(f.root, { recursive: true });
        }
    });
}

test("published Stable recovery requires docs files when metadata lists both assets", async () => {
    const f = await legacyFixture();
    try {
        for (const suffix of [".tar.gz", ".tar.gz.sha256"]) {
            f.assets.push({ name: `runwield-docs-${f.tag}${suffix}`, digest: `sha256:${"a".repeat(64)}` });
        }
        await fsWriteFile(f.metadata, JSON.stringify({ assets: f.assets }));
        await assertRejects(
            () => prepareReleaseAssets(f.input, f.output, f.tag, true, f.metadata),
            Error,
            `Expected one runwield-docs-${f.tag}.tar.gz`,
        );
        assertEquals(
            await fsStat(f.output)
                .then(() => true)
                .catch(() => false),
            false,
        );
    } finally {
        await fsRm(f.root, { recursive: true });
    }
});

test("published Stable recovery verifies the independent docs digest", async () => {
    const f = await fixture();
    try {
        await prepareReleaseAssets(f.input, f.output, f.tag);
        const docs = `runwield-docs-${f.tag}.tar.gz`;
        const assets: PublishedAsset[] = [];
        for (const name of expectedUploadFiles(f.tag)) {
            assets.push({
                name,
                digest: `sha256:${name === docs ? "a".repeat(64) : await sha256File(join(f.output, name))}`,
            });
        }
        const metadata = join(f.root, "published.json");
        await fsWriteFile(metadata, JSON.stringify({ assets }));
        const recovered = join(f.root, "recovered");
        await assertRejects(
            () => prepareReleaseAssets(f.output, recovered, f.tag, true, metadata),
            Error,
            `Published asset digest missing or mismatched: ${docs}`,
        );
        assertEquals(
            await fsStat(recovered)
                .then(() => true)
                .catch(() => false),
            false,
        );
    } finally {
        await fsRm(f.root, { recursive: true });
    }
});

for (const includeLicense of [false, true]) {
    test(`MIT publication rejects ${includeLicense ? "incorrect" : "missing"} license text`, async () => {
        const f = await fixture("v0.14.0-rc.1");
        try {
            const name = `wld-${f.tag}-darwin-arm64.tar.gz`;
            const stage = join(f.root, "stage-darwin-arm64");
            await fsWriteFile(join(stage, "LICENSE"), "obsolete license");
            const members = ["wld", "wld.build.json", ...(includeLicense ? ["LICENSE"] : [])];
            const packed = await captureScriptProcess("tar", {
                args: ["-czf", join(f.input, name), "-C", stage, ...members],
            });
            assertEquals(packed.success, true);
            await fsWriteFile(join(f.input, `${name}.sha256`), `${await sha256File(join(f.input, name))}  ${name}\n`);
            await assertRejects(() => prepareReleaseAssets(f.input, f.output, f.tag), Error, "source LICENSE");
        } finally {
            await fsRm(f.root, { recursive: true });
        }
    });
}
