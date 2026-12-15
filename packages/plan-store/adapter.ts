import type { PlanState } from "@runwield/plan-lifecycle";

export type DocumentKind = "plan" | "work-record";
export type PlanType = "change" | "epic" | "sequence";

export interface Entry {
    id: string;
    name: string;
    kind: DocumentKind;
    parentId?: string;
    archived: boolean;
}

export interface Plan extends Entry {
    kind: "plan";
    body: string;
    type: PlanType;
    dependencies: string[];
    initialSettings: Record<string, string | number | boolean>;
    state: PlanState;
    archivedAt?: string;
    sourceKey?: string;
}

export interface WorkRecord extends Entry {
    kind: "work-record";
    body: string;
    planIds: string[];
}

export type StoredDocument = Plan | WorkRecord;

export interface PlanWriter {
    id: string;
    token: string;
    owner: string;
}

/** One adapter instance serves a single Project. Write operations inside runExclusive must be short. */
export interface StorageAdapter {
    list(kind: DocumentKind, archived: boolean): Promise<Entry[]>;
    read(entry: Entry): Promise<StoredDocument>;
    save(document: StoredDocument, previous?: Entry): Promise<void>;
    remove(entry: Entry): Promise<void>;
    putAttachment(entry: Entry, digest: string, bytes: Uint8Array): Promise<void>;
    readAttachment(entry: Entry, digest: string): Promise<Uint8Array>;
    previousBody(id: string): Promise<string | undefined>;
    setPreviousBody(id: string, body?: string): Promise<void>;
    writer(id: string): Promise<PlanWriter | undefined>;
    setWriter(id: string, writer?: PlanWriter): Promise<void>;
    runExclusive<T>(key: string, operation: () => Promise<T>): Promise<T>;
}
