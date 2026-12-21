import * as fs from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { validate, fromLegacy } from "./settings";
import type { Settings } from "./contracts";

function read(path: string): unknown {
    try {
        return JSON.parse(fs.readFileSync(path, "utf8"));
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw new Error("Cannot read saved data; check permissions and JSON");
    }
}

function pairing(value: unknown): object {
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("Invalid pairing state");
    if ("tokens" in value) {
        const tokens = value.tokens;
        if (!tokens || Array.isArray(tokens) || typeof tokens !== "object" ||
            Object.values(tokens).some(t => typeof t !== "string" || !t)) {
            throw new Error("Invalid pairing tokens");
        }
    }
    return value;
}

export class Storage {
    constructor(readonly dir: string) {}

    load(): Settings {
        const value = read(join(this.dir, "settings.json"));
        return value === undefined ? {version: 1, receivers: []} : validate(value);
    }

    save(value: Settings) {
        this.write("settings.json", validate(value));
    }

    loadState(): object {
        const value = read(join(this.dir, "pairing.json"));
        return value === undefined ? {} : pairing(value);
    }

    saveState(value: object) {
        this.write("pairing.json", pairing(value));
    }

    heartbeat(status: object) {
        this.write("status.json", { ...status, timestamp: Date.now() });
    }

    status() {
        const status = read(join(this.dir, "status.json"));
        if (!status || typeof status !== "object" || !("timestamp" in status) ||
            typeof status.timestamp !== "number" || Date.now() - status.timestamp > 45_000 ||
            !("running" in status) || status.running !== true) throw new Error("No current heartbeat");
        return status;
    }

    import(path: string) {
        if (read(join(this.dir, "settings.json")) !== undefined) throw new Error("Settings already exist");
        this.save(fromLegacy(read(path)));
    }

    private write(name: string, value: object) {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const temp = join(this.dir, `.${name}.${randomUUID()}`);
        try {
            fs.writeFileSync(temp, JSON.stringify(value, null, 4) + "\n", {
                flag: "wx", mode: 0o600, flush: true,
            });
            fs.renameSync(temp, join(this.dir, name));
        } finally {
            fs.rmSync(temp, { force: true });
        }
    }
}
