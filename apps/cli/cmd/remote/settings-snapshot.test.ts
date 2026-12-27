import { workflowExecutionPreferences as executionPreferences } from "@runwield/workflow/execution-preferences";
import { fileURLToPath } from "node:url";
import { copyFile, readFile, rename } from "node:fs/promises";
import { spawnNativeProcess, captureForegroundProcess } from "@runwield/resources/process";
import { getCwd } from "@runwield/resources/home";
import { serveHttp } from "@runwield/resources/http-server";
import process from "node:process";
import {
    chmod as fsChmod,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertRejects, assertThrows } from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import { withProcessGlobalTestLock } from "../../../../test-support/process-global-lock.ts";
import {
    __resetSettingsForTests,
    setCustomSetting,
    getCustomSetting,
    getSettingsManager,
    isMascotEnabled,
    refreshNativeSettings,
} from "@runwield/pi-ai/settings";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import { configureRemotePersonalResources, PersonalResourcePathError } from "./personal-resources.ts";
import { configureRemoteSettingsConnection } from "@runwield/pi-ai/settings/remote";

test("remote synchronous settings refresh after a lost acknowledgement and an unrelated laptop write", async () => {
    await withProcessGlobalTestLock(async () => {
        const home = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        const project = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        const otherProject = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        const mounted = join(home, "mount");
        const previous = process.env["HOME"];
        process.env["HOME"] = home;
        await fsMkdir(join(home, ".wld"));
        await fsMkdir(mounted);
        const laptopPath = join(home, ".wld", "settings.json");
        const mountedPath = join(mounted, "settings.json");
        await fsMkdir(join(project, ".wld"));
        await fsWriteFile(
            join(project, ".wld", "settings.json"),
            JSON.stringify({ defaultProvider: "project-provider" }),
        );
        const service = spawnNativeProcess(process.execPath, {
            cwd: getCwd(),
            args: ["run", ...[], fileURLToPath(new URL("./testing/settings-service-fixture.ts", import.meta.url))],
            env: { HOME: home },
            stdin: "piped",
            stdout: "piped",
            stderr: "piped",
        });
        const reader = service.stdout.getReader();
        let line = "";
        while (!line.includes("\n")) {
            const chunk = await reader.read();
            if (chunk.done) throw new Error("Settings service did not start");
            line += new TextDecoder().decode(chunk.value);
        }
        reader.releaseLock();
        const connection: { port: number; credential: string } = JSON.parse(line.split("\n")[0]);
        const address = `http://127.0.0.1:${connection.port}`;
        const headers = { Authorization: `Bearer ${connection.credential}` };
        let dropped = 0;
        let dropAcknowledgements = false;
        let laptopWrite = Promise.resolve();
        const writeOnLaptop = async () => {
            const result = await captureForegroundProcess(process.execPath, {
                cwd: getCwd(),
                args: [
                    "run",
                    ...[],
                    fileURLToPath(new URL("./testing/settings-service-fixture.ts", import.meta.url)),
                    "write",
                ],
                env: { HOME: home },
            });
            if (result.code !== 0) throw new Error(new TextDecoder().decode(result.stderr));
        };
        const proxy = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
            const path = new URL(request.url).pathname;
            const response = await fetch(`${address}${path}`, {
                method: request.method,
                headers: request.headers,
                body: request.body,
            });
            if (path === "/settings/update" && dropAcknowledgements) {
                const attempt = dropped++;
                if (attempt < 2) {
                    await response.arrayBuffer(); // Laptop committed the update, but its acknowledgement was lost.
                    if (attempt === 0) {
                        laptopWrite = writeOnLaptop(); // The proxy request can time out before this writer finishes.
                        await laptopWrite;
                    }
                    return new Response(null, { status: 503 });
                }
            }
            return response;
        });
        try {
            const identity = { buildId: "b".repeat(64), protocol: 1 };
            assertEquals(
                (
                    await fetch(`${address}/handshake`, {
                        method: "POST",
                        headers,
                        body: JSON.stringify(identity),
                    })
                ).status,
                200,
            );
            assertEquals((await fetch(`${address}/readiness`, { method: "POST", headers })).status, 200);
            const port = proxy.addr;
            if (port.transport !== "tcp") throw new Error("Expected TCP");
            await fsWriteFile(laptopPath, JSON.stringify({ mascot: false }));
            assertEquals(isMascotEnabled(project), false);
            await fsRm(laptopPath);
            configureRemotePersonalResources({ globalRoot: mounted });
            assertEquals(isMascotEnabled(project), true);
            configureRemoteSettingsConnection({ port: port.port, credential: connection.credential });
            const manager = getSettingsManager(project);
            const readTheme = manager.getTheme;
            assertEquals(manager.getTheme(), undefined);
            assertEquals(manager.getDefaultProvider(), "project-provider");
            // Both the laptop and the mounted settings file start absent.
            await assertRejects(() => fsStat(laptopPath), Error, "ENOENT");
            assertEquals(getCustomSetting("theme", "global", project), undefined);
            await setCustomSetting("theme", "dark", "global", project);
            assertEquals(isMascotEnabled(project), true);
            const saveMascot = setCustomSetting("mascot", false, "global", project);
            assertEquals(isMascotEnabled(project), true);
            await saveMascot;
            assertEquals(isMascotEnabled(project), false);
            await assertRejects(() => fsStat(mountedPath), Error, "ENOENT");
            assertEquals(readTheme(), "dark");
            assertEquals(manager.getTheme(), "dark");
            assertEquals(getCustomSetting("theme", "global", project), "dark");
            await copyFile(laptopPath, mountedPath);
            assertEquals(manager.getTheme(), "dark");
            await setCustomSetting("other", 1, "global", project);
            await copyFile(laptopPath, mountedPath);
            dropAcknowledgements = true;
            await setCustomSetting("marker", "remote", "global", project);
            assertEquals(getCustomSetting("marker", "global", project), "remote");
            assertEquals(manager.getTheme(), "dark");
            // Wait for the independent writer even if the lost acknowledgement request timed out.
            await laptopWrite;
            // The receipt is older than the laptop's independent write; the mount catches up.
            await copyFile(laptopPath, mountedPath);
            assertEquals(getCustomSetting("marker", "global", project), "remote");
            assertEquals(readTheme(), "light");
            assertEquals(manager.getTheme(), "light");
            assertEquals(manager.getDefaultProvider(), "project-provider");
            assertEquals(getSettingsManager(project), manager);
            assertEquals(getCustomSetting("other", "global", project), 1);
            assertEquals(dropped, 2);
            // The settings command gets a laptop receipt before the mount catches up.
            await setCustomSetting("theme", "mono", "global", project);
            assertEquals(manager.getTheme(), "mono");
            assertEquals(manager.getDefaultProvider(), "project-provider");
            await setCustomSetting("theme", "project-theme", "project", project);
            assertEquals(manager.getTheme(), "project-theme");
            await fsWriteFile(mountedPath, JSON.stringify({ theme: "new-laptop-theme" }));
            assertEquals(manager.getTheme(), "project-theme");
            dropAcknowledgements = false;
            await setCustomSetting(
                "modelPresets",
                {
                    remote: {
                        agents: { engineer: { model: "laptop/engineer", temperature: 0.2 } },
                        visionFallback: { model: "laptop/vision" },
                    },
                },
                "global",
                project,
            );
            await modelPreferences.selectPersonalPreset(project, "remote");
            assertEquals(modelPreferences.listPresets(project).activeName, "remote");
            assertEquals(modelPreferences.forAgent(project, "engineer").model, "laptop/engineer");
            assertEquals(modelPreferences.visionFallback(project), "laptop/vision");
            await setCustomSetting(
                "modelPresets",
                {
                    remote: { agents: { engineer: { model: "project/engineer", temperature: 0 } } },
                },
                "project",
                project,
            );
            await setCustomSetting("visionFallback", { model: "project/vision" }, "project", project);
            assertEquals(modelPreferences.forAgent(project, "engineer"), {
                model: "project/engineer",
                thinkingLevel: undefined,
                temperature: 0,
            });
            assertEquals(modelPreferences.visionFallback(project), "project/vision");

            await modelPreferences.setDefaultModel(project, "laptop-default", "laptop-provider");
            await modelPreferences.setDefaultThinkingLevel("high", project);
            assertEquals(modelPreferences.defaults(project), {
                model: "laptop-default",
                provider: "project-provider",
                thinkingLevel: "high",
            });
            await modelPreferences.setDefaultModel(project, "laptop-model-only");
            assertEquals(getCustomSetting("defaultProvider", "global", project), "laptop-provider");
            await copyFile(laptopPath, mountedPath);
            assertEquals(manager.getDefaultModel(), "laptop-model-only");
            assertEquals(modelPreferences.forAgent(project, "engineer").model, "project/engineer");
            const validLaptopSettings = await readFile(laptopPath, "utf8");
            // The worker still has a valid mounted snapshot, but the laptop must reject changes to its corrupted file.
            for (const malformed of ['{"modelPresets":', "[]"]) {
                await fsWriteFile(laptopPath, malformed);
                await assertRejects(
                    () => modelPreferences.selectPersonalPreset(project, "codex"),
                    Error,
                    "Laptop settings update failed",
                );
                await assertRejects(
                    () => modelPreferences.selectPersonalPreset(project, null),
                    Error,
                    "Laptop settings update failed",
                );
                assertEquals(await readFile(laptopPath, "utf8"), malformed);
            }
            await fsWriteFile(laptopPath, validLaptopSettings);
            await setCustomSetting("plans", { archiveKeepLast: 8 }, "global", project);
            await executionPreferences.update(project, "project", {
                key: "autoMergePlansIntoTargetBranch",
                enabled: false,
            });
            await executionPreferences.update(project, "global", {
                key: "autoMergePlansIntoTargetBranch",
                enabled: true,
            });
            await executionPreferences.update(otherProject, "global", { key: "planDeliveryCopies", enabled: true });
            assertEquals(executionPreferences.read(project).autoMergePlansIntoTargetBranch, false);
            assertEquals(executionPreferences.read(otherProject).autoMergePlansIntoTargetBranch, true);
            assertEquals(executionPreferences.read(project).publication.plans, true);
            assertEquals(JSON.parse(await readFile(laptopPath, "utf8")).plans, {
                archiveKeepLast: 8,
                autoMergeIntoTargetBranch: true,
                deliveryCopies: true,
            });
            assertEquals(JSON.parse(await readFile(mountedPath, "utf8")).plans, undefined);
            assertEquals(executionPreferences.read(project).generateManualQaChecklist, false);
            await executionPreferences.update(project, "global", { key: "generateManualQaChecklist", enabled: true });
            await executionPreferences.update(project, "project", { key: "generateManualQaChecklist", enabled: false });
            assertEquals(executionPreferences.read(project).generateManualQaChecklist, false);
            assertEquals(executionPreferences.read(otherProject).generateManualQaChecklist, true);
            assertEquals(JSON.parse(await readFile(laptopPath, "utf8")).generateManualQaChecklist, true);
            const personalBeforeConsent = await readFile(laptopPath, "utf8");
            executionPreferences.rememberNonGitConsent(project, "quickFix");
            assertEquals(executionPreferences.hasNonGitConsent(project, "quickFix"), true);
            assertEquals(executionPreferences.hasNonGitConsent(otherProject, "quickFix"), false);
            assertEquals(await readFile(laptopPath, "utf8"), personalBeforeConsent);
            // A vanished mount cannot return the held manager's old personal values.
            const writeTheme = manager.setTheme;
            const laptopBeforeDetach = await readFile(laptopPath, "utf8");
            const mountedIdentity = await fsStat(mounted, { bigint: true });
            assertEquals(isMascotEnabled(project), false);
            await rename(mounted, join(home, "detached-mount"));
            assertEquals(isMascotEnabled(project), false);
            refreshNativeSettings();
            assertThrows(() => isMascotEnabled(project), PersonalResourcePathError);
            assertThrows(() => manager.getTheme(), PersonalResourcePathError);
            assertThrows(() => writeTheme("must-not-write-after-detach"), PersonalResourcePathError);
            assertEquals(await readFile(laptopPath, "utf8"), laptopBeforeDetach);
            assertThrows(() => getSettingsManager(project).getTheme(), PersonalResourcePathError);
            assertThrows(() => modelPreferences.listPresets(project), PersonalResourcePathError);
            // SSHFS can detach and leave its sealed local directory behind.
            await fsMkdir(mounted);
            await fsChmod(mounted, 0o500);
            const detachedIdentity = await fsStat(mounted, { bigint: true });
            assertEquals(detachedIdentity.dev, mountedIdentity.dev);
            if (detachedIdentity.ino === mountedIdentity.ino) throw new Error("Replacement must have a new inode");
            assertThrows(() => getCustomSetting("theme", "global", project), PersonalResourcePathError);
            assertThrows(() => manager.getTheme(), PersonalResourcePathError);
            assertThrows(() => getSettingsManager(project).getTheme(), PersonalResourcePathError);
            await fsChmod(mounted, 0o700);
            await fsWriteFile(mountedPath, JSON.stringify({ theme: "remote-account-theme" }));
            await fsChmod(mounted, 0o500);
            assertThrows(() => getCustomSetting("theme", "global", project), PersonalResourcePathError);
        } finally {
            await proxy.shutdown();
            await service.stdin.close();
            await service.status;
            __resetSettingsForTests();
            if (previous === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previous;
            await fsChmod(mounted, 0o700).catch(() => {});
            await fsRm(home, { recursive: true });
            await fsRm(project, { recursive: true });
            await fsRm(otherProject, { recursive: true });
        }
    });
});
