/** Image upload and read handlers for Workspace-hosted review surfaces. */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { getCwd } from "@runwield/resources/home";
import { resolveWorkspaceFile } from "./review-file-handlers.ts";

export interface ReviewImageOptions {
    cwd?: string;
    /** Linked readers cannot access temporary uploads or absolute paths. */
    projectOnly?: boolean;
}

const MAX_REVIEW_IMAGE_BYTES = 20 * 1024 * 1024;
const REVIEW_UPLOAD_DIR = join(tmpdir(), "runwield-plan-review");
const IMAGE_CONTENT_TYPES = new Map([
    [".png", "image/png"],
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".gif", "image/gif"],
    [".webp", "image/webp"],
]);

export function reviewUploadDir(): string {
    return REVIEW_UPLOAD_DIR;
}

export interface OwnedReviewImage {
    filePath: string;
    name: string;
    mimeType: string;
}

/** A private upload directory and handle table for one active review. */
export class ReviewImageUploads {
    #directory?: Promise<string>;
    #images = new Map<string, OwnedReviewImage>();
    #closed = false;
    #writes = new Set<Promise<string>>();

    get(handle: string): OwnedReviewImage | undefined {
        return this.#images.get(handle);
    }

    upload(request: Request) {
        return receiveReviewImage(request, (bytes, extension, name) => this.#store(bytes, extension, name));
    }

    async #store(bytes: Uint8Array, extension: string, name: string) {
        if (this.#closed) throw new Error("Review has ended.");
        const write = (async () => {
            const directory = await (this.#directory ??= mkdtemp(join(tmpdir(), "runwield-review-images-")));
            const handle = `${crypto.randomUUID()}${extension}`;
            const filePath = join(directory, handle);
            await writeFile(filePath, bytes, { mode: 0o600 });
            this.#images.set(handle, { filePath, name, mimeType: IMAGE_CONTENT_TYPES.get(extension)! });
            return handle;
        })();
        this.#writes.add(write);
        try {
            return await write;
        } finally {
            this.#writes.delete(write);
        }
    }

    async close() {
        this.#closed = true;
        await Promise.allSettled(this.#writes);
        this.#images.clear();
        const directory = await this.#directory?.catch(() => undefined);
        if (directory) await rm(directory, { recursive: true, force: true });
    }
}

async function storeReviewImage(bytes: Uint8Array, extension: string) {
    await mkdir(REVIEW_UPLOAD_DIR, { recursive: true });
    const path = join(REVIEW_UPLOAD_DIR, `${crypto.randomUUID()}${extension}`);
    await writeFile(path, bytes, { mode: 0o600 });
    return path;
}

export function storeReviewFeedbackImage(bytes: Uint8Array, mimeType: string) {
    const extension = [...IMAGE_CONTENT_TYPES].find(([, type]) => type === mimeType)?.[0];
    if (!extension || !hasValidImageMagic(bytes, extension) || bytes.byteLength > MAX_REVIEW_IMAGE_BYTES)
        throw new Error("Invalid review image content.");
    return storeReviewImage(bytes, extension);
}

export function reviewImageUploadApi(request: Request) {
    return receiveReviewImage(request, storeReviewImage);
}

async function receiveReviewImage(
    request: Request,
    store: (bytes: Uint8Array, extension: string, name: string) => Promise<string>,
): Promise<Response> {
    try {
        const formData = await request.formData();
        const file = formData.get("file");
        if (!(file instanceof File)) return new Response("No image provided.", { status: 400 });
        if (file.size > MAX_REVIEW_IMAGE_BYTES) {
            return new Response("Image exceeds the 20 MB upload limit.", { status: 413 });
        }

        const extension = normalizedImageExtension(file.name);
        if (!extension) return new Response("Unsupported image type.", { status: 400 });

        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!hasValidImageMagic(bytes, extension)) return new Response("Invalid image content.", { status: 400 });

        const path = await store(bytes, extension, file.name);
        return Response.json({ path, originalName: file.name }, { headers: { "cache-control": "no-store" } });
    } catch (error) {
        const message = error instanceof Error ? error.message : "Image upload failed.";
        return Response.json({ error: message }, { status: 500, headers: { "cache-control": "no-store" } });
    }
}

export async function reviewImageApi(request: Request, options: ReviewImageOptions = {}): Promise<Response> {
    const url = new URL(request.url);
    let rawPath = url.searchParams.get("path")?.trim();
    if (rawPath && options.projectOnly) {
        try {
            // Markdown destinations can already contain URL escapes before the query is encoded.
            rawPath = decodeURIComponent(rawPath);
        } catch {
            // A literal percent sign can also be part of a local filename.
        }
    }
    const headers = { "cache-control": "no-store" };
    if (!rawPath) return new Response("Image path required.", { status: 400, headers });

    const extension = normalizedImageExtension(rawPath);
    if (!extension) return new Response("Unsupported image type.", { status: 400, headers });

    const cwd = resolve(options.cwd || getCwd());
    const base = url.searchParams.get("base")?.trim() || "";
    try {
        if (options.projectOnly) {
            for (const value of [rawPath, base]) {
                if (
                    isAbsolute(value) ||
                    value.includes("\0") ||
                    value.includes("\\") ||
                    /^[a-z][a-z\d+.-]*:/i.test(value)
                )
                    throw Object.assign(new Error("Image path is outside this review workspace."), { code: "EACCES" });
            }
        }
        // Relative image bases are Project-relative, never process-relative.
        const path = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, base, rawPath);
        const root = isPathInside(path, cwd)
            ? cwd
            : !options.projectOnly && isPathInside(path, REVIEW_UPLOAD_DIR)
              ? REVIEW_UPLOAD_DIR
              : null;
        if (!root) throw Object.assign(new Error("Image path is outside this review workspace."), { code: "EACCES" });
        const file = resolveWorkspaceFile(root, relative(root, path).replaceAll("\\", "/"), {
            allowRelativeTraversal: true,
        });
        if (!file) return new Response("Image not found.", { status: 404, headers });
        const finalExtension = normalizedImageExtension(file.absolutePath);
        if (!finalExtension) return new Response("Unsupported image type.", { status: 400, headers });
        const bytes = await readFile(file.absolutePath);
        return new Response(new Uint8Array(bytes), {
            headers: {
                "content-type": IMAGE_CONTENT_TYPES.get(finalExtension) || "application/octet-stream",
                ...headers,
            },
        });
    } catch (error) {
        if (error instanceof Error && ["EACCES", "EPERM"].includes(Reflect.get(error, "code"))) {
            return new Response("Image path is outside this review workspace.", {
                status: 403,
                headers,
            });
        }
        if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") {
            return new Response("Image not found.", { status: 404, headers });
        }
        return new Response("Unable to read image.", { status: 500, headers });
    }
}

function hasValidImageMagic(bytes: Uint8Array, extension: string): boolean {
    if (extension === ".png") {
        return (
            bytes[0] === 0x89 &&
            bytes[1] === 0x50 &&
            bytes[2] === 0x4e &&
            bytes[3] === 0x47 &&
            bytes[4] === 0x0d &&
            bytes[5] === 0x0a &&
            bytes[6] === 0x1a &&
            bytes[7] === 0x0a
        );
    }
    if (extension === ".jpg" || extension === ".jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8;
    if (extension === ".gif") return bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
    if (extension === ".webp") {
        return bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    }
    return false;
}

function normalizedImageExtension(path: string): string {
    const extension = extname(path).toLowerCase();
    return IMAGE_CONTENT_TYPES.has(extension) ? extension : "";
}

function isPathInside(path: string, root: string): boolean {
    const rel = relative(resolve(root), resolve(path));
    return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel));
}

interface FeedbackImageReference {
    path: string;
    name: string;
}

export async function loadReviewFeedbackImages(cwd: string, images: readonly FeedbackImageReference[]) {
    const loaded: { base64: string; mimeType: string; name: string }[] = [];
    for (const [path, image] of new Map(images.map((image) => [image.path, image]))) {
        const url = new URL("http://localhost/api/image");
        url.searchParams.set("path", path);
        const response = await reviewImageApi(new Request(url), { cwd });
        if (!response.ok) continue;
        const mimeType = response.headers.get("content-type");
        if (!mimeType?.startsWith("image/")) continue;
        if (Number(response.headers.get("content-length")) > MAX_REVIEW_IMAGE_BYTES) continue;
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > MAX_REVIEW_IMAGE_BYTES) continue;
        loaded.push({
            base64: bytes.toString("base64"),
            mimeType,
            name: image.name,
        });
    }
    return loaded;
}
