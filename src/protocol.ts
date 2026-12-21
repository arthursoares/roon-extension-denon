import type { Change, Observed, Zone } from "./contracts";

type Field = keyof Observed;

export type Observation = {
    [K in Field]-?: { zone: Zone; key: K; value: NonNullable<Observed[K]> };
}[Field];

export type Query = { zone: Zone; key: Field; command: string };

export const powerQuery = (zone: Zone): Query => ({
    zone, key: "power", command: zone === "main" ? "ZM?" : "Z2?",
});

export const mainQueries: readonly Query[] = [
    { zone: "main", key: "input", command: "SI?" },
    { zone: "main", key: "volumeDb", command: "MV?" },
    { zone: "main", key: "muted", command: "MU?" },
];

const profileTokens = {
    dynamicEQ: "PSDYNEQ",
    dynamicVolume: "PSDYNVOL",
    referenceLevel: "PSREFLEV",
    multEQ: "PSMULTEQ",
} as const;

export const profileQueries: readonly Query[] = [
    { zone: "main", key: "dynamicEQ", command: `${profileTokens.dynamicEQ} ?` },
    { zone: "main", key: "dynamicVolume", command: `${profileTokens.dynamicVolume} ?` },
    { zone: "main", key: "referenceLevel", command: `${profileTokens.referenceLevel} ?` },
    { zone: "main", key: "multEQ", command: `${profileTokens.multEQ} ?` },
];

export function isProfile(key: Field): boolean {
    return Object.hasOwn(profileTokens, key);
}

const inputPattern = /^[A-Z0-9][A-Z0-9._/-]{0,31}$/;
const dynamicVolumes = ["OFF", "LIT", "MED", "HEV"] as const;
const referenceLevels = [0, 5, 10, 15] as const;
const multEQModes = ["AUDYSSEY", "BYP.LR", "FLAT", "OFF"] as const;

function isOneOf<T>(value: unknown, values: readonly T[]): value is T {
    return values.some((entry) => entry === value);
}

function dbFromWire(value: string): number | undefined {
    if (!/^\d{2}[05]?$/.test(value)) return undefined;
    const db = Number(value.slice(0, 2)) - 80 + (value[2] === "5" ? 0.5 : 0);
    return db <= 18 ? db : undefined;
}

export function decodeFrame(frame: string): Observation | undefined {
    if (frame === "ZMON" || frame === "ZMOFF") {
        return { zone: "main", key: "power", value: frame === "ZMON" };
    }
    if (frame === "Z2ON" || frame === "Z2OFF") {
        return { zone: "zone2", key: "power", value: frame === "Z2ON" };
    }
    if (frame === "MUON" || frame === "MUOFF") {
        return { zone: "main", key: "muted", value: frame === "MUON" };
    }
    if (frame.startsWith("SI")) {
        const value = frame.slice(2);
        if (inputPattern.test(value)) return { zone: "main", key: "input", value };
    }
    if (frame.startsWith("MV")) {
        const max = frame.startsWith("MVMAX ");
        const value = dbFromWire(frame.slice(max ? 6 : 2));
        if (value !== undefined) return { zone: "main", key: max ? "maxDb" : "volumeDb", value };
    }
    const [token, raw, extra] = frame.split(" ");
    if (extra !== undefined) return undefined;
    switch (token) {
        case profileTokens.dynamicEQ:
            if (raw === "ON" || raw === "OFF") {
                return { zone: "main", key: "dynamicEQ", value: raw === "ON" };
            }
            return undefined;
        case profileTokens.dynamicVolume:
            return isOneOf(raw, dynamicVolumes) ? { zone: "main", key: "dynamicVolume", value: raw } : undefined;
        case profileTokens.referenceLevel: {
            const value = /^\d{1,2}$/.test(raw) ? Number(raw) : undefined;
            return isOneOf(value, referenceLevels) ? { zone: "main", key: "referenceLevel", value } : undefined;
        }
        case profileTokens.multEQ:
            return isOneOf(raw, multEQModes) ? { zone: "main", key: "multEQ", value: raw } : undefined;
        default:
            return undefined;
    }
}

export function encodeWrite(zone: Zone, change: Change): { query: Query; command: string; expected: Change["value"] } {
    const { key, value } = change;
    if (key === "power" && typeof value === "boolean") {
        return { query: powerQuery(zone), command: `${zone === "main" ? "ZM" : "Z2"}${value ? "ON" : "OFF"}`, expected: value };
    }
    if (zone !== "main") throw new Error("Telnet Zone 2 supports power only");
    const query = [...mainQueries, ...profileQueries].find((item) => item.key === key);
    switch (key) {
        case "input":
            if (typeof value === "string" && inputPattern.test(value.toUpperCase())) {
                const expected = value.toUpperCase();
                return { query: query!, command: `SI${expected}`, expected };
            }
            break;
        case "volumeDb":
            if (Number.isFinite(value) && value >= -80 && value <= 18) {
                const expected = Math.round(value * 2) / 2 || 0;
                const units = expected + 80;
                const wire = `${String(Math.floor(units)).padStart(2, "0")}${units % 1 ? "5" : ""}`;
                return { query: query!, command: `MV${wire}`, expected };
            }
            break;
        case "muted":
            if (typeof value === "boolean") {
                return { query: query!, command: `MU${value ? "ON" : "OFF"}`, expected: value };
            }
            break;
        case "dynamicEQ":
            if (typeof value === "boolean") {
                return { query: query!, command: `${profileTokens[key]} ${value ? "ON" : "OFF"}`, expected: value };
            }
            break;
        case "dynamicVolume":
        case "referenceLevel":
        case "multEQ":
            if (key === "dynamicVolume" ? isOneOf(value, dynamicVolumes)
                : key === "referenceLevel" ? isOneOf(value, referenceLevels) : isOneOf(value, multEQModes)) {
                return { query: query!, command: `${profileTokens[key]} ${value}`, expected: value };
            }
            break;
    }
    throw new Error(`Invalid Telnet value for ${key}`);
}
