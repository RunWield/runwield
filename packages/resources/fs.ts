export { assertContainedPath, ContainedPathError, type ContainedFileSnapshot } from "./contained-path.ts";
export { openNativeFileLock, type NativeFileLock, type NativeLockSnapshot } from "./native-file-lock.ts";
export { recoverWindowsRename, tryReplaceWindowsFileSync } from "./native-file-replace-windows.ts";
export {
    ensurePrivateDir,
    replaceTextAtomically,
    syncParentDirectory,
    writeJsonAtomically,
    writeTextAtomically,
} from "./private-json-file.ts";

export { atomicWriteTextFile, atomicWriteTextFileIfAbsent, syncDirectory } from "./atomic-text-file.ts";

export { directoryExists, fileExists } from "./path-kind.ts";

export {
    isPathInside,
    moveContainedFile,
    readContainedFileBytes,
    readContainedTextFile,
    removeContainedCopy,
    type RetainedContainedCopy,
} from "./contained-text-file.ts";
