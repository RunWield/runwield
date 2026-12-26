import { captureForegroundProcess } from "@runwield/resources/process";
import { parseDiffToFiles } from "@plannotator/core/diff-files";
import { checkAuth, fetchPR, getUser, submitPRReview } from "@plannotator/shared/pr-provider.ts";
import type {
    CommandOptions,
    CommandResult,
    PRReviewFileComment,
    PRReviewFileLevelComment,
    PRRuntime,
} from "@plannotator/shared/pr-types.ts";
import type { CodeReviewAnnotation } from "@runwield/session-runtime/interactions";
import type { PRReviewTarget } from "./review-target.ts";
import { git } from "./git.ts";
import { ghScopedRuntime } from "@plannotator/shared/pr-github-account.ts";
import { apiArgs, encodeProject } from "@plannotator/shared/pr-gitlab.ts";
import { type OwnedReviewImage, ReviewImageUploads } from "../routes/api/review-image-handlers.ts";
import { githubImageUploader, uploadGitlabImage } from "./forge-image-upload.ts";

export function createPRRuntime(cwd: string): PRRuntime {
    async function run(cmd: string, args: string[], input?: string, options?: CommandOptions) {
        try {
            const result = await captureForegroundProcess(cmd, {
                cwd,
                args,
                stdinText: input,
                env: options?.env,
                signal: options?.signal,
            });
            return {
                stdout: new TextDecoder().decode(result.stdout),
                stderr: new TextDecoder().decode(result.stderr),
                exitCode: result.code,
            };
        } catch (error) {
            return { stdout: "", stderr: String(error), exitCode: 127 };
        }
    }
    return {
        runCommand: (cmd, args, options) => run(cmd, args, undefined, options),
        runCommandWithInput: run,
    };
}
function runtimeForReviewHost(target: PRReviewTarget): PRRuntime {
    const { ref, runtime } = target;
    const argsForHost = (cmd: string, args: string[]) =>
        cmd === "glab" && args[0] === "api" && !args.includes("--hostname") ? [...args, "--hostname", ref.host] : args;
    const optionsForHost = (cmd: string, options?: CommandOptions): CommandOptions | undefined =>
        cmd === "gh" ? { ...options, env: { ...options?.env, GH_HOST: ref.host } } : options;
    const runWithInput = runtime.runCommandWithInput?.bind(runtime);
    return {
        ...runtime,
        runCommand: (cmd, args, options) =>
            runtime.runCommand(cmd, argsForHost(cmd, args), optionsForHost(cmd, options)),
        ...(runWithInput && {
            runCommandWithInput: (cmd: string, args: string[], input: string, options?: CommandOptions) =>
                runWithInput(cmd, argsForHost(cmd, args), input, optionsForHost(cmd, options)),
        }),
    };
}

function suggestionMarkdown(code: string) {
    let length = 3;
    for (const run of code.matchAll(/`+/g)) length = Math.max(length, run[0].length + 1);
    const fence = "`".repeat(length);
    return `${fence}suggestion\n${code ? `${code}\n` : ""}${fence}`;
}

export function mapReviewAnnotations(feedback: string, annotations: CodeReviewAnnotation[]) {
    const fileComments: PRReviewFileComment[] = [];
    const fileLevelComments: PRReviewFileLevelComment[] = [];
    const body = [feedback];
    for (const annotation of annotations) {
        const path = annotation.file || annotation.path || annotation.filePath;
        const prose = annotation.guideProse || annotation.markdownPreview;
        const quote = prose && typeof prose === "object" && !Array.isArray(prose) ? prose.originalText : undefined;
        const text = [
            typeof quote === "string" && quote
                ? quote
                      .split(/\r?\n/)
                      .map((line) => `> ${line}`)
                      .join("\n")
                : "",
            annotation.text || annotation.comment || "",
            typeof annotation.suggestedCode === "string" && (annotation.suggestedCode || annotation.originalCode)
                ? suggestionMarkdown(annotation.suggestedCode)
                : "",
        ]
            .filter(Boolean)
            .join("\n\n");
        const line = typeof annotation.lineEnd === "number" ? annotation.lineEnd : annotation.line;
        const start = typeof annotation.lineStart === "number" ? annotation.lineStart : line;
        const side = annotation.side === "old" ? "LEFT" : "RIGHT";
        if (annotation.scope === "general" || !path) body.push(text);
        else if (annotation.scope === "file" || typeof line !== "number") fileLevelComments.push({ path, body: text });
        else {
            fileComments.push({
                path,
                line,
                side,
                body: text,
                ...(typeof start === "number" && start < line ? { start_line: start, start_side: side } : {}),
            });
        }
    }
    return { body: body.filter(Boolean).join("\n\n"), fileComments, fileLevelComments };
}
interface PostReviewOptions {
    action: "comment" | "approve";
    feedback: string;
    annotations: CodeReviewAnnotation[];
    signal?: AbortSignal;
    globalAttachments?: { path: string; name: string }[];
}

interface PublicationState {
    uploads: ReviewImageUploads;
    urls: Map<string, string>;
    sent: Set<string>;
    sentAnnotationIds: Set<string>;
    uncertain: boolean;
    approved: boolean;
    feedbackPosted: boolean;
    head?: string;
}

/** Pictures and confirmed Forge mutations belong to one active review surface. */
export class ForgeReviewPublication {
    readonly #ledger: PublicationState = {
        uploads: new ReviewImageUploads(),
        urls: new Map(),
        sent: new Set(),
        sentAnnotationIds: new Set(),
        uncertain: false,
        approved: false,
        feedbackPosted: false,
    };

    get status() {
        const { head, uncertain, sentAnnotationIds } = this.#ledger;
        return { head, uncertain, postedAnnotationIds: [...sentAnnotationIds] };
    }

    upload(request: Request) {
        return this.#ledger.uploads.upload(request);
    }

    image(handle: string) {
        return this.#ledger.uploads.get(handle);
    }

    close() {
        return this.#ledger.uploads.close();
    }

    async submit(target: PRReviewTarget, options: PostReviewOptions) {
        options.signal?.throwIfAborted();
        target = { ...target, runtime: runtimeForReviewHost(target) };
        const comparison = await checkPostingHead(target);
        if (comparison.status === "refused") return comparison;
        options.signal?.throwIfAborted();
        return await publishReview(target, options, this.#ledger, comparison.rawPatch);
    }
}

async function checkPostingHead(target: PRReviewTarget) {
    const { metadata, rawPatch } = await fetchPR(target.runtime, target.ref);
    if (metadata.headSha !== target.metadata.headSha) {
        return {
            status: "refused" as const,
            message: "The PR head changed. Review the refreshed diff before posting.",
        };
    }
    if (
        target.worktree &&
        ((await git(target.worktree.path, ["status", "--porcelain"])) ||
            (await git(target.worktree.path, ["rev-parse", "HEAD"])) !== metadata.headSha)
    )
        return { status: "refused" as const, message: "Push the Engineer changes before posting to the PR." };
    return { status: "current" as const, rawPatch };
}

function readPictures(value: CodeReviewAnnotation["images"], publication: PublicationState) {
    const pictures = new Map<string, OwnedReviewImage>();
    if (value === undefined) return pictures;
    if (!Array.isArray(value)) throw new Error("Remove the invalid picture reference before posting.");
    for (const item of value) {
        const handle = item && typeof item === "object" && !Array.isArray(item) ? item.path : undefined;
        const image = typeof handle === "string" ? publication.uploads.get(handle) : undefined;
        if (!image || typeof handle !== "string") {
            throw new Error(
                "A picture does not belong to this review or is no longer available. Remove it or attach it again.",
            );
        }
        pictures.set(handle, image);
    }
    return pictures;
}

function pictureMarkdown(pictures: Map<string, OwnedReviewImage>, urls: Map<string, string>) {
    return [...pictures]
        .map(([handle, image]) => {
            const name =
                image.name
                    .split(/[/\\]/)
                    .at(-1)
                    ?.replace(/[^\p{L}\p{N} ._-]/gu, "_") || "Picture";
            return `![${name}](<${urls.get(handle)}>)`;
        })
        .join("\n\n");
}

function withPictures(text: string, pictures: Map<string, OwnedReviewImage>, urls: Map<string, string>) {
    return [text, pictureMarkdown(pictures, urls)].filter(Boolean).join("\n\n");
}

function posted(action: PostReviewOptions["action"]) {
    return { status: "posted" as const, message: action === "approve" ? "PR approved." : "Comments posted." };
}

const UNCERTAIN_MESSAGE =
    "The forge did not confirm whether the review was posted. Check the PR or MR in the forge before posting again. Nothing was retried automatically.";

async function publishReview(
    target: PRReviewTarget,
    options: PostReviewOptions,
    publication: PublicationState,
    rawPatch: string,
) {
    const { signal } = options;
    if (publication.uncertain) return { status: "partial" as const, message: UNCERTAIN_MESSAGE };
    if (publication.head && publication.head !== target.metadata.headSha) {
        // The annotations confirmed on the old head must never be replayed automatically.
        return {
            status: "partial" as const,
            message: "Part of this review was posted on an older head. Check the forge before starting a new review.",
        };
    }
    const notes = options.annotations
        .map((note, index) => ({
            note,
            key: typeof note.id === "string" ? `id:${note.id}` : `note:${index}:${JSON.stringify(note)}`,
        }))
        .filter(({ key }) => !publication.sent.has(key));
    const pictures = notes.map(({ note }) => readPictures(note.images, publication));
    const generalPictures = publication.feedbackPosted
        ? new Map<string, OwnedReviewImage>()
        : readPictures(options.globalAttachments, publication);
    const outstanding = new Map([...generalPictures, ...pictures.flatMap((items) => [...items])]);
    await checkAuth(target.runtime, target.ref);
    signal?.throwIfAborted();
    if (outstanding.size > 0) {
        const ref = target.ref;
        if (ref.platform === "github" && options.action === "approve") {
            const user = await getUser(target.runtime, ref);
            if (!user || !target.metadata.author.trim()) {
                throw new Error(
                    "Could not verify who is approving this GitHub pull request. Check gh auth status and try again.",
                );
            }
            if (user.toLowerCase() === target.metadata.author.toLowerCase()) {
                throw new Error("GitHub does not let you approve your own pull request. Use Post comments instead.");
            }
        }
        const uploader =
            ref.platform === "github" && [...outstanding].some(([id]) => !publication.urls.has(id))
                ? await githubImageUploader(target.runtime, ref, signal)
                : undefined;
        for (const [id, image] of outstanding) {
            if (publication.urls.has(id)) continue;
            signal?.throwIfAborted();
            if (!(await Bun.file(image.filePath).exists()))
                throw new Error("A picture is missing. Remove it or attach it again before posting.");
            const url =
                ref.platform === "gitlab"
                    ? await uploadGitlabImage(target.runtime, ref, image, signal)
                    : await uploader!(image);
            publication.urls.set(id, url);
        }
        // Uploads can take time. Check the head and local checkout again before submitting.
        const comparison = await checkPostingHead(target);
        if (comparison.status === "refused") return comparison;
        rawPatch = comparison.rawPatch;
    }
    signal?.throwIfAborted();
    const rendered = notes
        .map(({ note, key }, index) => ({
            key,
            id: typeof note.id === "string" ? note.id : undefined,
            ...mapReviewAnnotations("", [
                { ...note, text: withPictures(note.text || note.comment || "", pictures[index], publication.urls) },
            ]),
        }))
        .filter(({ body, fileComments, fileLevelComments }) =>
            [body, ...fileComments.map((item) => item.body), ...fileLevelComments.map((item) => item.body)].some(
                (text) => text.trim(),
            ),
        );
    const feedback = publication.feedbackPosted
        ? ""
        : withPictures(options.feedback, generalPictures, publication.urls);
    if (options.action === "comment" && !feedback.trim() && rendered.length === 0)
        return { status: "empty" as const, message: "Add a comment or picture before posting." };
    if (target.ref.platform === "gitlab")
        return await postGitlabReview(target, options, publication, feedback, rendered, rawPatch);
    const mapped = {
        body: [feedback, ...rendered.map((note) => note.body)].filter(Boolean).join("\n\n"),
        fileComments: rendered.flatMap((note) => note.fileComments),
        fileLevelComments: rendered.flatMap((note) => note.fileLevelComments),
    };
    return await postGithubReview(target, options, publication, mapped, outstanding.size > 0);
}

type MappedReview = ReturnType<typeof mapReviewAnnotations>;
interface ForgeReviewNote extends MappedReview {
    key: string;
    id?: string;
}

/** Read the CLI's HTTP status without changing the JSON passed to the upstream review code. */
async function runMutation(runtime: PRRuntime, cmd: string, args: string[], input: string, options?: CommandOptions) {
    if (!runtime.runCommandWithInput) throw new Error("The forge CLI does not support review submission.");
    const reply = await runtime.runCommandWithInput(cmd, [...args, "--include"], input, options);
    const headers = /^HTTP\/\S+ (\d{3})[^\r\n]*(?:\r?\n[^\r\n]+)*\r?\n\r?\n/.exec(reply.stdout);
    const status = headers ? Number(headers[1]) : undefined;
    const rejected = status !== undefined && status >= 400 && status < 500 && status !== 408;
    const result: CommandResult = {
        ...reply,
        exitCode: status !== undefined && (status < 200 || status >= 300) ? reply.exitCode || 1 : reply.exitCode,
        stdout: headers ? reply.stdout.slice(headers[0].length) : reply.stdout,
    };
    return { result, rejected };
}

async function postGithubReview(
    target: PRReviewTarget,
    options: PostReviewOptions,
    publication: PublicationState,
    mapped: MappedReview,
    hasPictures: boolean,
) {
    if (target.ref.platform !== "github") throw new Error("Expected a GitHub review.");
    const ref = target.ref;
    const cli = ghScopedRuntime(target.runtime, ref);
    const endpoint = `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/reviews`;
    let pendingId: number | undefined;
    let checkingSubmission = false;
    let submittedOrDeleted = false;
    let sentRequest = false;
    let definitivelyRejected = false;
    const runtime: PRRuntime = {
        ...target.runtime,
        runCommand: async (cmd, args, cmdOptions) => {
            const reply = await target.runtime.runCommand(cmd, args, cmdOptions);
            if (checkingSubmission && args.includes("DELETE") && reply.exitCode === 0) submittedOrDeleted = true;
            return reply;
        },
        runCommandWithInput: async (cmd, args, input, cmdOptions) => {
            options.signal?.throwIfAborted();
            sentRequest = true;
            definitivelyRejected = false;
            const { result, rejected } = await runMutation(target.runtime, cmd, args, input, {
                ...cmdOptions,
                signal: options.signal,
            });
            definitivelyRejected = rejected;
            const creatingPending =
                args.includes(endpoint) && mapped.fileLevelComments.length > 0 && !checkingSubmission;
            if (creatingPending && result.exitCode === 0) {
                const pending = parsePendingReview(result.stdout);
                if (pending) pendingId = pending.id;
            }
            if (args.some((arg) => arg.startsWith(`${endpoint}/`) && arg.endsWith("/events"))) {
                checkingSubmission = true;
                return result;
            }
            if (
                result.exitCode !== 0 &&
                (!rejected || (hasPictures && (creatingPending || args.includes("graphql"))))
            ) {
                throw new Error(
                    "GitHub could not post the review. Check permissions and the selected comment locations.",
                );
            }
            if (hasPictures && args.includes("graphql")) {
                const response = JSON.parse(result.stdout);
                if (
                    response.errors?.length ||
                    typeof response.data?.addPullRequestReviewThread?.thread?.id !== "string"
                )
                    throw new Error("GitHub could not post a file comment. Check permissions and the selected file.");
            }
            return result;
        },
    };
    try {
        const result = await submitPRReview(
            runtime,
            ref,
            target.metadata.headSha,
            options.action,
            mapped.body || (options.action === "comment" && mapped.fileComments.length ? "Review comments" : ""),
            mapped.fileComments,
            mapped.fileLevelComments,
        );
        if (result.status === "complete") return posted(options.action);
        throw new Error("GitHub did not complete the review.");
    } catch (error) {
        if (pendingId !== undefined && !checkingSubmission) {
            const deleted = await cli
                .runCommand("gh", ["api", `${endpoint}/${pendingId}`, "--hostname", ref.host, "--method", "DELETE"])
                .catch(() => undefined);
            submittedOrDeleted = deleted?.exitCode === 0;
        }
        if (sentRequest && !submittedOrDeleted && (pendingId !== undefined || !definitivelyRejected)) {
            publication.uncertain = true;
            return { status: "partial" as const, message: UNCERTAIN_MESSAGE };
        }
        throw error;
    }
}

function parsePendingReview(stdout: string) {
    try {
        const pending = JSON.parse(stdout) as { id?: number; node_id?: string };
        return typeof pending?.id === "number" && typeof pending.node_id === "string" ? { id: pending.id } : undefined;
    } catch {
        return undefined;
    }
}

async function postGitlabReview(
    target: PRReviewTarget,
    options: PostReviewOptions,
    publication: PublicationState,
    feedback: string,
    notes: ForgeReviewNote[],
    rawPatch: string,
) {
    if (target.ref.platform !== "gitlab") throw new Error("Expected a GitLab review.");
    const ref = target.ref;
    const head = target.metadata.headSha;
    const endpoint = `projects/${encodeProject(ref.projectPath)}/merge_requests/${ref.iid}`;
    const json = ["--method", "POST", "--input", "-", "-H", "Content-Type:application/json"];
    const files = new Map(parseDiffToFiles(rawPatch).map((file) => [file.path, file]));
    const failures: string[] = [];
    const reads = new Map<string, Promise<CommandResult>>();
    const runtime: PRRuntime = {
        ...target.runtime,
        runCommand: (cmd, args, cmdOptions) => {
            // Line positions in the same attempt use the same diff. Do not refetch the patch for each line.
            const key = JSON.stringify(args);
            const prior = reads.get(key);
            if (prior) return prior;
            const read = target.runtime.runCommand(cmd, args, { ...cmdOptions, signal: options.signal });
            reads.set(key, read);
            return read;
        },
        runCommandWithInput: async (cmd, args, input, cmdOptions) => {
            if (publication.uncertain) throw new Error(UNCERTAIN_MESSAGE);
            options.signal?.throwIfAborted();
            // GitLab's approvals API accepts the exact reviewed head.
            if (args.includes(`${endpoint}/approve`)) input = JSON.stringify({ sha: head });
            try {
                const { result, rejected } = await runMutation(target.runtime, cmd, args, input, {
                    ...cmdOptions,
                    signal: options.signal,
                });
                if (result.exitCode !== 0 && !rejected) publication.uncertain = true;
                return result;
            } catch (error) {
                publication.uncertain = true;
                throw error;
            }
        },
    };
    const record = (note: ForgeReviewNote) => {
        publication.sent.add(note.key);
        if (note.id !== undefined) publication.sentAnnotationIds.add(note.id);
        publication.head = head;
    };
    const submit = (action: PostReviewOptions["action"], body: string, lines: PRReviewFileComment[] = []) =>
        submitPRReview(runtime, ref, head, action, body, lines);
    const generalNotes = notes.filter((note) => note.body);
    const body = [feedback, ...generalNotes.map((note) => note.body)].filter(Boolean).join("\n\n");
    if (body.trim()) {
        try {
            await submit("comment", body);
            if (feedback) publication.feedbackPosted = true;
            for (const note of generalNotes) record(note);
            publication.head = head;
        } catch {
            failures.push("GitLab did not post the general comments.");
        }
    }
    for (const note of notes) {
        if (publication.uncertain) break;
        if (note.body) continue;
        const file = note.fileLevelComments[0];
        try {
            if (file) {
                const diffFile = files.get(file.path);
                if (!diffFile) throw new Error("The file is not in the current GitLab diff.");
                const metadata = await runtime.runCommand("glab", apiArgs(ref.host, endpoint));
                const refs = (
                    JSON.parse(metadata.stdout) as {
                        diff_refs?: { head_sha?: string; start_sha?: string; base_sha?: string };
                    }
                )?.diff_refs;
                if (metadata.exitCode !== 0 || refs?.head_sha !== head || !refs.base_sha || !refs.start_sha) {
                    throw new Error("The reviewed GitLab diff is not current.");
                }
                const result = await runtime.runCommandWithInput!(
                    "glab",
                    apiArgs(ref.host, `${endpoint}/discussions`, json),
                    JSON.stringify({
                        body: file.body,
                        position: {
                            position_type: "file",
                            base_sha: refs.base_sha,
                            start_sha: refs.start_sha,
                            head_sha: head,
                            new_path: diffFile.path,
                            old_path: diffFile.oldPath ?? diffFile.path,
                        },
                    }),
                );
                if (result.exitCode !== 0) throw new Error("GitLab refused the file discussion.");
            } else if (note.fileComments.length) {
                await submit("comment", "", note.fileComments);
            } else continue;
            record(note);
        } catch (error) {
            const comment = file ?? note.fileComments[0];
            failures.push(`GitLab did not post a comment on ${comment.path}: ${comment.body} (${String(error)}).`);
        }
    }
    if (
        !publication.uncertain &&
        !publication.approved &&
        options.action === "approve" &&
        (!failures.length || publication.head)
    ) {
        try {
            await submit("approve", "");
            publication.approved = true;
            publication.head = head;
        } catch {
            failures.push("GitLab did not approve the merge request. Check approval permissions and the current head.");
        }
    }
    if (publication.uncertain) return { status: "partial" as const, message: UNCERTAIN_MESSAGE };
    if (failures.length)
        return {
            status: "partial" as const,
            message: `${publication.head ? "Review partially posted. " : "Review not posted. "}${failures.join(" ")} Retry or remove the unsent comments.${publication.approved ? " GitLab already recorded the approval." : ""}`,
        };
    return options.action === "approve" ? { status: "posted" as const, message: "MR approved." } : posted("comment");
}
