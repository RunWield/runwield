import { deepStrictEqual as assertEquals, ok as assert, rejects as assertRejects } from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import process from "node:process";
import { getCwd, getHomeDir } from "@runwield/resources/home";
import { join } from "node:path";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import { sessionImageAttachments } from "@runwield/session-runtime/host/image-attachments";
import { readSessionImageAttachment, saveImageAttachment } from "@runwield/session-runtime/persistence/host";
import { __resetSettingsForTests } from "@runwield/pi-ai/settings";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import { RunWieldModelRegistry } from "@runwield/pi-ai/models";

interface VisionFallbackSettings {
    model: string;
}

interface VisionSettings {
    visionFallback: VisionFallbackSettings;
}

type VisionSettingsCallback = (tempHome: string, tempProject: string) => Promise<void>;

const NO_MODEL_DISCOVERY_NETWORK = {
    fetch: () => Promise.reject(new Error("Unexpected model discovery network call")),
};

function makeSessionManager(id = "session-1"): SessionManager {
    return SessionManager.inMemory(`/tmp/${id}`);
}

async function removeTempDir(path: string) {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            await fsRm(path, { recursive: true });
            return;
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
            lastError = error instanceof Error ? error : new Error(String(error));
            await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        }
    }
    if (lastError) throw lastError;
}

test("persistImageAttachment stores session-scoped file and resolves attachment ref", async () => {
    await withProcessGlobalTestLock(async () => {
        const originalHome = getHomeDir();
        const tempHome = await fsMkdtemp(join(tmpdir(), "runwield-images-home-"));
        const cwd = await fsMkdtemp(join(tmpdir(), "runwield-images-project-"));
        try {
            process.env["HOME"] = tempHome;
            const sessionManager = makeSessionManager("abc");
            const stored = await sessionImageAttachments.persist(
                { base64: btoa("hello"), mimeType: "image/png" },
                sessionManager,
                cwd,
            );
            assertEquals(stored.ref?.startsWith("attachment:"), true);
            assertEquals(await fsReadFile(stored.path || "", "utf8"), "hello");
            assertEquals(stored.path?.startsWith(sessionImageAttachments.localDirectory(sessionManager, cwd)), true);

            const resolved = await sessionImageAttachments.resolveLocalPath(stored.ref || "", {
                sessionManager: sessionManager,
                cwd,
            });
            assertEquals(resolved.mimeType, "image/png");
            assertEquals(resolved.refType, "attachment");
        } finally {
            if (originalHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = originalHome;
            await removeTempDir(tempHome);
            await removeTempDir(cwd);
        }
    });
});

test("resolveImageRef resolves safe project-relative paths and rejects escapes", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-image-path-"));
    try {
        await fsWriteFile(join(cwd, "screenshot.png"), new Uint8Array([1, 2, 3]));
        const local = await sessionImageAttachments.resolveLocalPath("@screenshot.png", { cwd });
        assertEquals(local.mimeType, "image/png");
        assertEquals(local.refType, "local");

        await assertRejects(() => sessionImageAttachments.resolveLocalPath("../outside.png", { cwd }), /escapes/);
        await assertRejects(
            () => sessionImageAttachments.resolveLocalPath("attachment:not-a-uuid", { cwd }),
            /Invalid image attachment/,
        );
    } finally {
        await removeTempDir(cwd);
    }
});

test("direct image preparation retains portable references but leaves local text and image bytes unchanged", async () => {
    const directory = await fsMkdtemp(join(tmpdir(), "runwield-direct-images-"));
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4v5/hPwAHPQK+n3URYwAAAABJRU5ErkJggg==";
    try {
        const bytes = Uint8Array.from(atob(data), (byte) => byte.charCodeAt(0));
        const image = { base64: data, mimeType: "image/png" };
        const local = saveImageAttachment(image, directory);
        assert(local.path);
        assert(local.ref);
        assertEquals(new Uint8Array(await fsReadFile(local.path)), bytes);
        const portable = readSessionImageAttachment(local.ref, directory);
        assertEquals(portable, { ...image, ref: local.ref });
        const activeModel = { input: ["text", "image"] };
        const text = "Describe the amber pixel.";
        const modelImage: ImageContent = { type: "image", data: image.base64, mimeType: image.mimeType };
        assertEquals(sessionImageAttachments.prepareForTurn({ text, images: [local], activeModel }), {
            ok: true,
            text,
            images: [modelImage],
            mode: "direct",
        });
        assertEquals(sessionImageAttachments.prepareForTurn({ text, images: [portable], activeModel }), {
            ok: true,
            text: `${text}\n\n${sessionImageAttachments.formatMarker(portable)}`,
            images: [modelImage],
            mode: "direct",
        });
        assertEquals(sessionImageAttachments.prepareForTurn({ text, images: [local, portable, image], activeModel }), {
            ok: true,
            text: `${text}\n\n${sessionImageAttachments.formatMarker(portable)}`,
            images: [modelImage, modelImage, modelImage],
            mode: "direct",
        });
    } finally {
        await removeTempDir(directory);
    }
});

async function withVisionSettings(settings: VisionSettings, fn: VisionSettingsCallback) {
    const originalHome = getHomeDir();
    const originalCwd = getCwd();
    const tempHome = await fsMkdtemp(join(tmpdir(), "runwield-vision-settings-home-"));
    const tempProject = await fsMkdtemp(join(tmpdir(), "runwield-vision-settings-project-"));
    try {
        process.env["HOME"] = tempHome;
        process.chdir(tempProject);
        await fsMkdir(".wld", { recursive: true });
        await fsWriteFile(".wld/settings.json", JSON.stringify(settings));
        __resetSettingsForTests();
        await fn(tempHome, tempProject);
    } finally {
        __resetSettingsForTests();
        process.chdir(originalCwd);
        if (originalHome === undefined) delete process.env["HOME"];
        else process.env["HOME"] = originalHome;
        await removeTempDir(tempHome);
        await removeTempDir(tempProject);
    }
}

test("resolveVisionFallbackModel reports unknown, unauthenticated, and non-vision fallback", async () => {
    await withProcessGlobalTestLock(async () => {
        for (const scenario of [
            { id: "missing", models: [], apiKey: "test-key", expected: "Unknown visionFallback.model" },
            {
                id: "vision",
                models: [{ id: "vision", input: ["text", "image"] }],
                apiKey: undefined,
                expected: "No API key configured",
            },
            {
                id: "text",
                models: [{ id: "text", input: ["text"] }],
                apiKey: "test-key",
                expected: "not vision-capable",
            },
        ]) {
            await withVisionSettings(
                { visionFallback: { model: `fixture-vision/${scenario.id}` } },
                async (home, cwd) => {
                    const configDir = join(home, ".wld");
                    await fsMkdir(configDir, { recursive: true });
                    await fsWriteFile(
                        join(configDir, "models.json"),
                        JSON.stringify({
                            providers: {
                                "fixture-vision": {
                                    baseUrl: "https://example.invalid/v1",
                                    api: "openai-completions",
                                    apiKey: scenario.apiKey,
                                    models: scenario.models,
                                },
                            },
                        }),
                    );
                    const registry = new RunWieldModelRegistry({ configDir });
                    await assertRejects(
                        () => sessionImageAttachments.resolveVisionFallback(registry, cwd, NO_MODEL_DISCOVERY_NETWORK),
                        { message: new RegExp(scenario.expected) },
                    );
                },
            );
        }
    });
});

test("resolveVisionFallbackModel rejects Antigravity before model discovery", async () => {
    await withProcessGlobalTestLock(async () => {
        await withVisionSettings({ visionFallback: { model: "agy-cli/gemini-3.8-flash" } }, async (home, cwd) => {
            const registry = new RunWieldModelRegistry({ configDir: join(home, ".wld") });
            await assertRejects(
                () => sessionImageAttachments.resolveVisionFallback(registry, cwd, NO_MODEL_DISCOVERY_NETWORK),
                /Antigravity/,
            );
        });
    });
});

test("resolveVisionFallbackModel discovers configured provider models", async () => {
    await withProcessGlobalTestLock(async () => {
        await withVisionSettings({ visionFallback: { model: "local/discovered" } }, async (tempHome, tempProject) => {
            await fsMkdir(join(tempHome, ".wld"), { recursive: true });
            await fsWriteFile(
                join(tempHome, ".wld", "models.json"),
                JSON.stringify({
                    providers: {
                        local: {
                            baseUrl: "https://example.invalid/v1",
                            api: "openai-completions",
                            apiKey: "test-key",
                        },
                    },
                }),
            );
            const registry = new RunWieldModelRegistry({ configDir: join(tempHome, ".wld") });
            const network = {
                fetch: () => Promise.resolve(Response.json({ data: [{ id: "discovered" }] })),
            };
            const resolved = await sessionImageAttachments.resolveVisionFallback(registry, tempProject, network);
            assertEquals(resolved?.modelRef, "local/discovered");
            assertEquals(resolved?.model.input, ["text", "image"]);
            assertEquals(getCwd().endsWith(tempProject.replace(/^\/private/, "")), true);
        });
    });
});
