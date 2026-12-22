import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { ghScopedRuntime } from "@plannotator/shared/pr-github-account.ts";
import { encodeProject } from "@plannotator/shared/pr-gitlab.ts";
import type { CommandResult, GithubPRRef, GitlabMRRef, PRRuntime } from "@plannotator/shared/pr-types.ts";
import type { OwnedReviewImage } from "../routes/api/review-image-handlers.ts";

function uploadResponse(result: CommandResult, label: string) {
    const reply = /^HTTP\/\S+ (\d{3})[^\r\n]*\r?\n/.exec(result.stdout);
    const status = reply ? Number(reply[1]) : undefined;
    if (result.exitCode !== 0 || (status !== undefined && (status < 200 || status >= 300))) {
        if (status === 401 || status === 403 || status === 404) {
            throw new Error(
                `${label} refused the picture upload. Check the signed-in credential and repository write access, or remove the picture.`,
            );
        }
        throw new Error(
            `${label} could not upload a picture${status ? ` (HTTP ${status})` : ""}. Retry or remove the picture.`,
        );
    }
    try {
        const json = reply ? result.stdout.replace(/^[\s\S]*?\r?\n\r?\n/, "") : result.stdout;
        return JSON.parse(json) as { url?: string; full_path?: string };
    } catch {
        throw new Error(`${label} did not return a picture URL. Retry or remove the picture.`);
    }
}

function imageUrl(value: string | undefined, origin?: string) {
    if (!value || typeof value !== "string" || /[\s<>\\]/.test(value)) return undefined;
    try {
        const url = new URL(value, origin);
        if (url.protocol === "https:" && !url.username && !url.password && (!origin || url.origin === origin))
            return url.href;
    } catch {
        // The provider returned no usable image URL.
    }
}

export async function githubImageUploader(runtime: PRRuntime, ref: GithubPRRef, signal?: AbortSignal) {
    const host = ref.host.toLowerCase();
    if (host !== "github.com" && !/^[a-z0-9-]+\.ghe\.com$/.test(host)) {
        throw new Error(
            "GitHub Enterprise Server does not support picture uploads. Remove the pictures to post this review.",
        );
    }
    const gh = ghScopedRuntime(runtime, ref);
    const repo = await gh.runCommand(
        "gh",
        [
            "api",
            "graphql",
            "--hostname",
            host,
            "-f",
            "query=query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { databaseId viewerPermission } }",
            "-f",
            `owner=${ref.owner}`,
            "-f",
            `repo=${ref.repo}`,
        ],
        { signal },
    );
    let repository: { databaseId?: number; viewerPermission?: string } | undefined;
    if (repo.exitCode === 0) {
        try {
            repository = JSON.parse(repo.stdout)?.data?.repository;
        } catch {
            // Report the failed lookup below.
        }
    }
    if (!repository?.databaseId || !Number.isSafeInteger(repository.databaseId) || repository.databaseId < 1)
        throw new Error("GitHub could not verify the repository for picture uploads. Check the signed-in credential.");
    if (repository.viewerPermission && !["ADMIN", "MAINTAIN", "WRITE"].includes(repository.viewerPermission))
        throw new Error(
            "GitHub picture uploads require repository write access. Remove the pictures or use a credential with write access.",
        );
    const repositoryId = String(repository.databaseId);
    return async (image: OwnedReviewImage) => {
        // GitHub CLI v2.102.0 internal/attachments/client.go sends raw file bytes to this host.
        const endpoint = new URL(`https://uploads.${host}/user-attachments/assets`);
        endpoint.search = new URLSearchParams({
            name: uploadName(image),
            content_type: image.mimeType,
            repository_id: repositoryId,
        }).toString();
        const result = await gh.runCommand(
            "gh",
            [
                "api",
                endpoint.href,
                "--hostname",
                host,
                "--method",
                "POST",
                "--input",
                image.filePath,
                "--include",
                "-H",
                "Content-Type: application/octet-stream",
                "-H",
                "Accept: application/vnd.github+json",
            ],
            { signal },
        );
        const url = imageUrl(uploadResponse(result, "GitHub")?.url);
        if (!url) throw new Error("GitHub did not return a picture URL. Retry or remove the picture.");
        return url;
    };
}

function uploadName(image: OwnedReviewImage) {
    const extension = extname(image.filePath);
    const stem = image.name
        .split(/[/\\]/)
        .at(-1)
        ?.slice(0, -extension.length)
        .replace(/[^\w.-]/g, "_")
        .slice(0, 100);
    return `${stem || "picture"}${extension}`;
}

export async function uploadGitlabImage(
    runtime: PRRuntime,
    ref: GitlabMRRef,
    image: OwnedReviewImage,
    signal?: AbortSignal,
) {
    const origin = new URL(`https://${ref.host}`).origin;
    const form = new FormData();
    form.append("file", Bun.file(image.filePath, { type: image.mimeType }), uploadName(image));
    const request = new Response(form);
    // Read Bun's generated boundary before consuming the multipart body.
    const contentType = request.headers.get("content-type");
    if (!contentType) throw new Error("GitLab picture upload could not be prepared.");
    const directory = await mkdtemp(join(tmpdir(), "runwield-mr-upload-"));
    try {
        const path = join(directory, "multipart");
        await writeFile(path, new Uint8Array(await request.arrayBuffer()), { mode: 0o600 });
        signal?.throwIfAborted();
        const result = await runtime.runCommand(
            "glab",
            [
                "api",
                `projects/${encodeProject(ref.projectPath)}/uploads`,
                "--hostname",
                ref.host,
                "--method",
                "POST",
                "--input",
                path,
                "--include",
                "-H",
                `Content-Type: ${contentType}`,
            ],
            { signal },
        );
        const asset = uploadResponse(result, "GitLab");
        // GitLab's url is project-relative Markdown; full_path works in MR discussions too.
        const url =
            imageUrl(asset?.full_path, origin) ||
            (typeof asset?.url === "string" && asset.url.startsWith("/uploads/")
                ? imageUrl(`/${ref.projectPath}${asset.url}`, origin)
                : undefined);
        if (!url) throw new Error("GitLab did not return a picture URL. Retry or remove the picture.");
        return url;
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}
