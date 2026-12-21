import { get } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { Capabilities, Change, Observed, ReceiverConfig, Transport, Zone } from "./contracts";

const STATUS: Record<Zone, string> = {
    main: "/goform/formMainZone_MainZoneXmlStatusLite.xml",
    zone2: "/goform/formZone2_Zone2XmlStatusLite.xml",
};
const DIRECT = "/goform/formiPhoneAppDirect.xml";
const DEVICE_INFO = ["/goform/Deviceinfo.xml", "/Deviceinfo.xml"];
const MAX_BODY_BYTES = 128 * 1024;
const READBACK_INTERVAL_MS = 100;
const MIN_DB = -80;
const MAX_DB = 18;
const INPUT_CODE = /^[A-Z0-9][A-Z0-9./_ -]{0,30}$/;
const parser = new XMLParser({
    ignoreDeclaration: true,
    parseTagValue: false,
    processEntities: false,
    maxNestedTags: 32,
});

type XmlNode = Record<string, unknown>;
type Sources = { enabled: string[]; disabled: string[] };

function node(value: unknown): XmlNode | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as XmlNode;
}

function text(value: unknown): string | undefined {
    const leaf = node(value)?.value ?? value;
    if (typeof leaf === "string") return leaf.trim() || undefined;
}

function xml(body: string): XmlNode {
    if (/<!DOCTYPE/i.test(body) || XMLValidator.validate(body) !== true) {
        throw new Error("Invalid receiver XML");
    }
    const result = node(parser.parse(body));
    if (!result) throw new Error("Invalid receiver XML");
    return result;
}

function inputCode(value: unknown): string | undefined {
    const code = text(value);
    if (code && INPUT_CODE.test(code)) return code;
}

function values(value: unknown): unknown[] {
    const inner = node(value)?.value ?? value;
    return Array.isArray(inner) ? inner : [inner];
}

function sourceList(item: XmlNode): Sources | undefined {
    if (!Object.hasOwn(item, "InputFuncList")) return;
    const codes = values(item.InputFuncList);
    const flags = item.SourceDelete === undefined ? undefined : values(item.SourceDelete);
    // When advertised, SourceDelete is aligned by position with InputFuncList.
    // If incomplete, do not treat any unverified entries as enabled.
    if (flags && flags.length !== codes.length) return { enabled: [], disabled: [] };
    const enabled = new Set<string>();
    const disabled = new Set<string>();
    codes.forEach((value, i) => {
        const code = inputCode(value);
        if (!code) return;
        const flag = flags && text(flags[i]);
        if (!flags || flag === "USE") enabled.add(code);
        else disabled.add(code);
    });
    return { enabled: [...enabled].filter(code => !disabled.has(code)), disabled: [...disabled] };
}

function dbValue(value: unknown): number | undefined {
    const raw = text(value);
    if (!raw || !/^[+-]?\d+(?:\.\d+)?$/.test(raw)) return;
    const db = Number(raw);
    if (db >= MIN_DB && db <= MAX_DB && Number.isInteger(db * 2)) return db;
}

function switchValue(value: unknown, standby = false): boolean | undefined {
    const raw = text(value)?.toUpperCase();
    if (raw === "ON") return true;
    if (raw === "OFF" || (standby && raw === "STANDBY")) return false;
}

function status(item: XmlNode, zone: Zone): Observed {
    const power = switchValue(zone === "zone2" ?
        item.ZonePower ?? item.Zone2Power ?? item.Power : item.Power, true);
    const input = inputCode(item.InputFuncSelect);
    const volumeDb = dbValue(item.MasterVolume);
    const muted = switchValue(item.Mute);
    const maxDb = dbValue(item.MaxVolume);
    if (power === undefined && input === undefined && volumeDb === undefined && muted === undefined) {
        throw new Error("Receiver status contains no recognized fields");
    }
    return {
        ...(power === undefined ? {} : { power }),
        ...(input === undefined ? {} : { input }),
        ...(volumeDb === undefined ? {} : { volumeDb }),
        ...(muted === undefined ? {} : { muted }),
        ...(maxDb === undefined ? {} : { maxDb }),
    };
}

export class HttpTransport implements Transport {
    private readonly base: URL;
    private lifetime?: AbortController;
    private model?: string;
    private liteSources?: Sources;
    private deviceSources?: Sources;
    private readonly seenInputs = new Set<string>();

    constructor(private readonly config: ReceiverConfig, private readonly timeoutMs = 2500) {
        const port = config.port ?? 8080;
        if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(config.host) ||
            !Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error("Invalid receiver HTTP host or port");
        }
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
            throw new Error("Invalid receiver HTTP timeout");
        }
        this.base = new URL(`http://${config.host}:${port}/`);
    }

    async open(update: (zone: Zone, state: Observed) => void, _lost: () => void): Promise<void> {
        // HTTP has no persistent connection; poll failures reject read() rather
        // than firing an independent connection-lost callback.
        this.close();
        const lifetime = new AbortController();
        this.lifetime = lifetime;
        this.model = undefined;
        this.liteSources = undefined;
        this.deviceSources = undefined;
        this.seenInputs.clear();
        const signal = this.operationSignal();
        const states: [Zone, Observed][] = [];
        let lastError: unknown = new Error("No zones configured for the receiver");
        try {
            for (const { zone } of this.config.zones) {
                try {
                    states.push([zone, await this.readStatus(zone, signal)]);
                } catch (error) {
                    lastError = error;
                }
            }
            if (!states.length) throw lastError;
            await this.readDeviceInfo(signal);
            lifetime.signal.throwIfAborted();
            for (const [zone, state] of states) {
                lifetime.signal.throwIfAborted();
                update(zone, state);
            }
        } catch (error) {
            if (this.lifetime === lifetime) this.close();
            throw error;
        }
    }

    capabilities(zone: Zone): Capabilities {
        return {
            inputs: zone === "main" ? this.mainInputs() : [],
            volume: zone === "main",
            audyssey: false,
            ...(this.model ? { model: this.model } : {}),
        };
    }

    async read(zone: Zone): Promise<Observed> {
        return this.readStatus(zone, this.operationSignal());
    }

    async write(zone: Zone, change: Change): Promise<Observed> {
        const command = this.command(zone, change);
        const signal = this.operationSignal();
        await this.sendCommand(command, signal);
        // HTTP 200 is not confirmation (notably for disabled inputs). Do not
        // issue the command again; only retry the read until the same deadline.
        try {
            for (;;) {
                try {
                    const state = await this.readStatus(zone, signal);
                    if (state[change.key] === change.value) return state;
                } catch {
                    signal.throwIfAborted();
                }
                await delay(READBACK_INTERVAL_MS, undefined, { signal });
            }
        } catch (error) {
            throw new Error(`Receiver did not confirm ${change.key}`, { cause: error });
        }
    }

    close(): void {
        this.lifetime?.abort();
        this.lifetime = undefined;
    }

    private operationSignal(): AbortSignal {
        if (!this.lifetime) throw new Error("Receiver HTTP transport is closed");
        return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.timeoutMs)]);
    }

    private mainInputs(): string[] {
        const discovered = this.liteSources ?? this.deviceSources;
        const configuredTarget = this.config.zones.find(({ zone }) => zone === "main")?.input;
        const fallback = configuredTarget ? [...this.seenInputs, configuredTarget] : this.seenInputs;
        const candidates = this.config.inputs ?? discovered?.enabled ?? fallback;
        return [...new Set(candidates)].filter(code => INPUT_CODE.test(code) && !discovered?.disabled.includes(code));
    }

    private command(zone: Zone, change: Change): string {
        if (change.key === "power") {
            return (zone === "main" ? "ZM" : "Z2") + (change.value ? "ON" : "OFF");
        }
        if (zone === "main") {
            if (change.key === "muted") return change.value ? "MUON" : "MUOFF";
            if (change.key === "input") {
                if (!this.mainInputs().includes(change.value)) throw new Error("Unsupported receiver input");
                return `SI${change.value}`;
            }
            if (change.key === "volumeDb") {
                const limit = this.config.zones.find(({ zone }) => zone === "main")?.maxDb ?? MAX_DB;
                const db = change.value;
                if (typeof db !== "number" || !Number.isInteger(db * 2) ||
                    db < MIN_DB || db > Math.min(MAX_DB, limit)) {
                    throw new Error("Receiver volume must be within range in half-dB steps");
                }
                const steps = (db - MIN_DB) * 2;
                return `MV${String(Math.floor(steps / 2)).padStart(2, "0")}${steps % 2 ? "5" : ""}`;
            }
        }
        throw new Error(`HTTP receiver does not support ${change.key} writes for ${zone}`);
    }

    private async readStatus(zone: Zone, signal: AbortSignal): Promise<Observed> {
        const item = node(xml(await this.request(STATUS[zone], signal)).item);
        if (!item) throw new Error("Invalid receiver status document");
        const state = status(item, zone);
        signal.throwIfAborted();
        if (zone === "main") {
            this.liteSources = sourceList(item) ?? this.liteSources;
            if (state.input && this.seenInputs.size < 128) this.seenInputs.add(state.input);
        }
        return state;
    }

    private async readDeviceInfo(signal: AbortSignal): Promise<void> {
        for (const path of DEVICE_INFO) {
            if (signal.aborted) return;
            try {
                const doc = xml(await this.request(path, signal));
                signal.throwIfAborted();
                const info = node(doc.Device_Info ?? doc.DeviceInfo ?? doc.item);
                if (!info) continue;
                const model = text(info.ModelName);
                if (model && model.length <= 120 && !/[\x00-\x1f\x7f]/.test(model)) this.model = model;
                this.deviceSources = sourceList(info);
                if (this.model || this.deviceSources) return;
            } catch {
                // This metadata endpoint is optional on some models/firmware.
            }
        }
    }

    private sendCommand(command: string, signal: AbortSignal): Promise<void> {
        // The receiver mutates on GET. Native fetch can replay a GET on 421;
        // use one native HTTP request with no redirect or retry handling here.
        const url = new URL(`${DIRECT}?${encodeURIComponent(command)}`, this.base);
        return new Promise((resolve, reject) => {
            const request = get(url, { signal, agent: false, headers: { "Cache-Control": "no-store" } }, response => {
                response.on("error", reject);
                const code = response.statusCode ?? 0;
                if (code < 200 || code >= 300) {
                    reject(new Error(`Receiver HTTP status ${code}`));
                    response.destroy();
                    return;
                }
                const tooLarge = () => {
                    reject(new Error("Receiver HTTP body exceeds size limit"));
                    response.destroy();
                };
                if (Number(response.headers["content-length"]) > MAX_BODY_BYTES) {
                    tooLarge();
                    return;
                }
                let bytes = 0;
                response.on("data", (chunk: Buffer) => {
                    bytes += chunk.length;
                    if (bytes > MAX_BODY_BYTES) tooLarge();
                });
                response.on("end", () => {
                    if (signal.aborted) reject(signal.reason);
                    else resolve();
                });
            });
            request.on("error", reject);
        });
    }

    private async request(path: string, signal: AbortSignal): Promise<string> {
        const response = await fetch(new URL(path, this.base), {
            method: "GET",
            signal,
            redirect: "error",
            cache: "no-store",
        });
        if (!response.ok || Number(response.headers.get("content-length")) > MAX_BODY_BYTES) {
            void response.body?.cancel().catch(() => undefined);
            if (!response.ok) throw new Error(`Receiver HTTP status ${response.status}`);
            throw new Error("Receiver HTTP body exceeds size limit");
        }
        if (!response.body) return "";
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let body = "";
        let bytes = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                bytes += value.byteLength;
                if (bytes > MAX_BODY_BYTES) {
                    void reader.cancel().catch(() => undefined);
                    throw new Error("Receiver HTTP body exceeds size limit");
                }
                body += decoder.decode(value, { stream: true });
            }
            signal.throwIfAborted();
            return body + decoder.decode();
        } finally {
            reader.releaseLock();
        }
    }
}
