async function readPierreLock(path: string) {
    const lock = Bun.JSONC.parse(await Bun.file(new URL(path, import.meta.url)).text());
    if (
        !lock ||
        typeof lock !== "object" ||
        !("packages" in lock) ||
        !lock.packages ||
        typeof lock.packages !== "object" ||
        !("patchedDependencies" in lock) ||
        !lock.patchedDependencies ||
        typeof lock.patchedDependencies !== "object"
    )
        throw new Error(`Unable to read Pierre resolutions and patches from ${path}.`);
    return {
        packages: new Map(
            Object.entries(lock.packages).flatMap(([name, fields]) =>
                Array.isArray(fields) && typeof fields[0] === "string" ? [[name, fields[0]]] : [],
            ),
        ),
        patches: new Map(Object.entries(lock.patchedDependencies)),
    };
}

const lock = await readPierreLock("../bun.lock");
const pinned = await readPierreLock("../third_party/plannotator/bun.lock");

for (const name of ["@pierre/diffs", "@pierre/trees"]) {
    const reviewedResolution = pinned.packages.get(name);
    const reviewedPatch = reviewedResolution && pinned.patches.get(reviewedResolution);
    const expectedPatch = reviewedPatch && `third_party/plannotator/${reviewedPatch}`;
    const resolved = Array.from(lock.packages).filter(([key]) => key === name || key.endsWith(`/${name}`));
    if (
        !expectedPatch ||
        !lock.packages.has(name) ||
        resolved.some(([, version]) => version !== reviewedResolution || lock.patches.get(version) !== expectedPatch)
    ) {
        throw new Error(
            `${name} must resolve to the reviewed Plannotator version with its exact patch. Review the fixes before upgrading.`,
        );
    }
}
console.log("Stock Pierre resolutions and patches match the reviewed Plannotator lock.");
