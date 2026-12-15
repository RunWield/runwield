// Legacy journals used a lossy path key, so two different paths could share a journal.
import { createHash } from "node:crypto";
import { basename } from "node:path";
export function legacyMetricKey(path: string) {
    const key = "--" + path.split(/[\\/]/).filter(Boolean).join("-").replace(/:/g, "-") + "--";
    if (key.length <= 120) return key;
    return (
        "--" + basename(path).slice(0, 40) + "-" + createHash("sha256").update(path).digest("hex").slice(0, 32) + "--"
    );
}
