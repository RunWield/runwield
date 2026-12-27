import type { LocalFileSessionStore } from "./file-session-store-types.ts";
import { openLocalFileSessionStore } from "./file-session-store-local.ts";

/** Owns only stores created inside SessionRuntime. */
export class FileSessionStoreOwner {
    #store: LocalFileSessionStore | null;
    #ownsStore: boolean;

    constructor(store: LocalFileSessionStore | null, ownsStore = false) {
        this.#store = store;
        this.#ownsStore = Boolean(store && ownsStore);
    }

    current(): LocalFileSessionStore | null {
        return this.#store;
    }

    ensure(): LocalFileSessionStore {
        if (!this.#store) {
            this.#store = openLocalFileSessionStore();
            this.#ownsStore = true;
        }
        return this.#store;
    }

    closeOwned(): void {
        if (!this.#store || !this.#ownsStore) return;
        this.#store.close();
        this.#store = null;
        this.#ownsStore = false;
    }
}
