import { db, conf } from "@agent-smith/core";
import type { ConfigFile } from "@agent-smith/types";

function getConfig(): { found: boolean, conf: ConfigFile, path: string } {
    const fp = db.readFilePaths();
    let confFilePath = "";
    //let promptFilePath = "";
    for (const p of fp) {
        if (p.name == "conf") {
            confFilePath = p.path;
            break
        }
    }
    if (confFilePath == "") {
        return { found: false, conf: {}, path: "" }
    }
    const c = conf.readConf(confFilePath);
    return { found: c.found, conf: c.data, path: confFilePath }
}

function createAwaiter<T>() {
    let resolveFn: (value: T) => void;
    let rejectFn: (reason?: any) => void;

    const promise = new Promise<T>((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
    });

    return {
        promise,
        resolve: resolveFn!,
        reject: rejectFn!
    };
}

function createPause() {
    let isActive = false;
    let resolveFn: ((value: true) => void) | null = null;
    let waitPromise: Promise<true> | null = null;
    return {
        start() {
            if (isActive) return;
            isActive = true;
            waitPromise = new Promise<true>((resolve) => { resolveFn = resolve; });
        },
        end() {
            if (!isActive) return;
            isActive = false;
            const r = resolveFn;
            waitPromise = null;
            resolveFn = null;
            r?.(true);
        },
        get isActive() { return isActive; },
        get wait() { return waitPromise ?? Promise.resolve(true); },
    };
}

const excludedTaskTypes = ["app", "workflow", "terminal"];

export {
    getConfig,
    createAwaiter,
    createPause,
    excludedTaskTypes,
}