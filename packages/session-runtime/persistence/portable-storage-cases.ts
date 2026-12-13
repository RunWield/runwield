import { deepEqual, equal, ok, throws } from "node:assert/strict";
import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import {
    ensureProject,
    FileSessionManifestCache,
    listManifests,
    listProjectsFromDisk,
    pathExists,
    readJson,
    sessionDirForRoot,
    sessionProjectView,
    writeManifest,
} from "./file-session-storage.ts";
import { FILE_SESSION_STORE_VERSION, manifestPath, recoveryDescriptorPath } from "@runwield/session-files";
import type { FileSessionManifest } from "./file-session-store-types.ts";
import { projects } from "@runwield/projects";

interface PortableStorageCase {
    name: string;
    run(): void;
}

export const portableStorageCases: PortableStorageCase[] = [];
function registerCase(name: string, run: () => void): void {
    portableStorageCases.push({ name, run });
}

const timestamp = "2026-01-01T00:00:00.000Z";

function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "portable-session-")));
    const projectRoot = join(root, "project");
    const baseDir = join(root, "sessions");
    mkdirSync(projectRoot);
    const project = ensureProject(baseDir, projectRoot);
    const sessionDir = sessionDirForRoot(baseDir, projectRoot);
    const transcriptPath = join(sessionDir, "transcript.jsonl");
    writeFileSync(transcriptPath, "transcript\n");
    const manifest: FileSessionManifest = {
        version: FILE_SESSION_STORE_VERSION,
        runwieldSessionId: "session",
        projectId: project.projectId,
        transcriptCwd: projectRoot,
        displayName: "first",
        source: "test",
        createdAt: timestamp,
        updatedAt: timestamp,
        currentSegmentId: "segment",
        segments: [
            {
                segmentId: "segment",
                runwieldSessionId: "session",
                projectId: project.projectId,
                piSessionId: "pi",
                transcriptPath,
                transcriptCwd: projectRoot,
                ordinal: 0,
                kind: "planning",
                headerVersion: 3,
                headerTimestamp: timestamp,
                firstCatalogedAt: timestamp,
                lastCatalogedAt: timestamp,
                lineageParentSegmentId: null,
                lineageParentPiSessionId: null,
                lineageGroupKey: null,
                lineageRecordedAt: null,
            },
        ],
    };
    const path = manifestPath(sessionDir, "session");
    writeManifest(manifest, path);
    return {
        root,
        projectRoot,
        baseDir,
        project,
        projectPath: projects.byIdSync(project.projectId)!.path,
        sessionDir,
        transcriptPath,
        manifest,
        path,
    };
}

registerCase("portable Project identity uses the saved Project Session directory", () => {
    const f = fixture();
    try {
        equal(ensureProject(f.baseDir, f.projectRoot).projectId, f.project.projectId);
        deepEqual(
            listProjectsFromDisk(f.baseDir)
                .filter((project) => project.projectId === f.project.projectId)
                .map(sessionProjectView),
            [f.project],
        );
        equal(f.sessionDir, join(projects.byIdSync(f.project.projectId)!.path, "sessions"));
        throws(() => ensureProject(f.baseDir, "relative"), /must be absolute/);
        throws(() => ensureProject(f.baseDir, f.transcriptPath), /must be a directory/);
        if (platform !== "win32") {
            const alias = join(f.root, "alias");
            symlinkSync(f.projectRoot, alias);
            equal(ensureProject(f.baseDir, alias).projectId, f.project.projectId);
        }
    } finally {
        rmSync(f.projectPath, { recursive: true, force: true });
        rmSync(f.root, { recursive: true, force: true });
    }
});

registerCase("portable filesystem readers distinguish absence, invalid JSON and path errors", () => {
    const f = fixture();
    try {
        const missing = join(f.root, "missing");
        equal(pathExists(missing), false);
        equal(
            listProjectsFromDisk(missing).some((project) => project.projectId === f.project.projectId),
            true,
        );
        throws(() => readJson(missing), { code: "ENOENT" });
        if (platform === "win32") equal(pathExists(join(f.transcriptPath, "child")), false);
        else throws(() => pathExists(join(f.transcriptPath, "child")), { code: "ENOTDIR" });
        throws(() => listProjectsFromDisk(f.transcriptPath), { code: "ENOTDIR" });
        writeFileSync(f.path, "broken json");
        throws(() => readJson(f.path), SyntaxError);
        if (platform !== "win32") {
            const brokenLink = join(f.root, "broken-link");
            symlinkSync(missing, brokenLink);
            equal(pathExists(brokenLink), true);
        }
    } finally {
        rmSync(f.projectPath, { recursive: true, force: true });
        rmSync(f.root, { recursive: true, force: true });
    }
});

registerCase("manifest cache observes atomic replacements even with the same length and mtime", () => {
    const f = fixture();
    try {
        const cache = new FileSessionManifestCache(f.baseDir);
        const oldTime = new Date("2026-01-02T00:00:00.000Z");
        utimesSync(f.path, oldTime, oldTime);
        cache.remember(f.path, f.manifest);
        const first = cache.readPath(f.path);
        ok(first);
        first.manifest.displayName = "caller mutation";
        first.manifest.segments[0].transcriptPath = "caller-mutated transcript";
        equal(cache.readPath(f.path)?.manifest.displayName, "first");
        equal(cache.readPath(f.path)?.manifest.segments[0].transcriptPath, f.transcriptPath);
        const before = statSync(f.path);
        f.manifest.displayName = "other";
        writeManifest(f.manifest, f.path);
        utimesSync(f.path, oldTime, oldTime);
        equal(statSync(f.path).size, before.size);
        equal(statSync(f.path).mtime.getTime(), before.mtime.getTime());
        equal(cache.readPath(f.path)?.manifest.displayName, "other");
        equal(cache.findByTranscriptPath(f.transcriptPath)?.manifest.displayName, "other");
        rmSync(f.path);
        equal(cache.readPath(f.path), null);
        equal(cache.resolve("session", f.project.projectId)?.manifest.displayName, "other");
        equal(pathExists(f.path), true);
    } finally {
        rmSync(f.projectPath, { recursive: true, force: true });
        rmSync(f.root, { recursive: true, force: true });
    }
});

registerCase("recovery preserves damaged manifests and restores transcript-adjacent evidence", () => {
    const f = fixture();
    try {
        deepEqual(readJson(recoveryDescriptorPath(f.transcriptPath)), readJson(f.path));
        writeFileSync(f.path, "corrupt original bytes");
        const recovered = listManifests(f.sessionDir);
        equal(recovered.length, 1);
        equal(recovered[0].manifest.runwieldSessionId, "session");
        const damaged = readdirSync(join(f.sessionDir, ".runwield", "session-bundles", "session")).find((name) =>
            name.startsWith("manifest.json.damaged-"),
        );
        ok(damaged);
        equal(
            readFileSync(join(f.sessionDir, ".runwield", "session-bundles", "session", damaged), "utf8"),
            "corrupt original bytes",
        );
    } finally {
        rmSync(f.projectPath, { recursive: true, force: true });
        rmSync(f.root, { recursive: true, force: true });
    }
});

for (const ownerState of ["intact", "missing manifest", "missing manifest and project record"]) {
    registerCase(`worktree recovery keeps one Session authority with ${ownerState}`, () => {
        const f = fixture();
        try {
            const worktreeRoot = join(f.root, "worktree");
            mkdirSync(worktreeRoot);
            const worktree = ensureProject(f.baseDir, worktreeRoot);
            const worktreeSessionDir = sessionDirForRoot(f.baseDir, worktreeRoot);
            const repairTranscript = join(worktreeSessionDir, "repair.jsonl");
            writeFileSync(repairTranscript, "repair transcript\n");
            f.manifest.segments.push({
                ...f.manifest.segments[0],
                segmentId: "repair",
                piSessionId: "repair-pi",
                transcriptPath: repairTranscript,
                transcriptCwd: worktreeRoot,
                ordinal: 1,
                kind: "semantic_repair",
            });
            f.manifest.currentSegmentId = "repair";
            writeManifest(f.manifest, f.path);
            if (ownerState !== "intact") {
                rmSync(f.path);
                rmSync(recoveryDescriptorPath(f.transcriptPath));
            }
            if (ownerState === "missing manifest and project record") {
                rmSync(join(f.sessionDir, ".runwield", "project.json"));
            }

            deepEqual(
                listManifests(worktreeSessionDir),
                [],
                "A repair transcript must not create another saved Session bundle",
            );
            equal(pathExists(f.path), true);
            deepEqual(
                listManifests(f.sessionDir, true)[0].manifest,
                f.manifest,
                "Recovery must retain the owning Project's manifest",
            );
            rmSync(projects.byIdSync(worktree.projectId)!.path, { recursive: true, force: true });
        } finally {
            rmSync(f.projectPath, { recursive: true, force: true });
            rmSync(f.root, { recursive: true, force: true });
        }
    });
}
