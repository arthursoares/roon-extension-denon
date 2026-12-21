import { z } from "zod";
import type { Settings } from "./contracts";

const code = z.string().regex(/^[A-Z0-9][A-Z0-9./_-]{0,30}$/);
const volume = z.number().min(-79.5).max(0).multipleOf(0.5);
const profile = z.strictObject({
    dynamicEQ: z.boolean().optional(),
    dynamicVolume: z.enum(["OFF", "LIT", "MED", "HEV"]).optional(),
    referenceLevel: z.union([z.literal(0), z.literal(5), z.literal(10), z.literal(15)]).optional(),
    multEQ: z.enum(["AUDYSSEY", "BYP.LR", "FLAT", "OFF"]).optional(),
});
const zone = z.strictObject({
    zone: z.enum(["main", "zone2"]),
    name: z.string().trim().min(1).max(80),
    input: code.optional(),
    maxVolumeMode: z.enum(["dynamic", "fixed"]).optional(),
    maxDb: volume.optional(),
    startupDb: volume.optional(),
    profile: profile.optional(),
    restore: z.boolean().optional(),
    powerOffBoth: z.boolean().optional(),
}).refine(v => v.maxVolumeMode === undefined || v.maxDb === undefined)
    .refine(v => v.startupDb === undefined || v.startupDb <= (v.maxDb ?? 0))
    .refine(v => v.zone === "main" || !(v.input || v.profile || v.restore || v.startupDb !== undefined));

const receiver = z.strictObject({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    host: z.string().trim().toLowerCase().max(253).regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
    transport: z.enum(["telnet", "http"]),
    port: z.number().int().min(1).max(65535).optional(),
    zones: z.array(zone).min(1).max(2),
    inputs: z.array(code).max(128).optional(),
    audyssey: z.boolean().optional(),
}).refine(r => new Set(r.zones.map(v => v.zone)).size === r.zones.length)
    .refine(r => r.zones.every(v => !v.input || !r.inputs || r.inputs.includes(v.input)));

const settings = z.strictObject({
    version: z.literal(1),
    receivers: z.array(receiver).max(32),
}).refine(s => new Set(s.receivers.map(r => r.id)).size === s.receivers.length)
    .refine(s => new Set(s.receivers.map(r => r.host)).size === s.receivers.length);

export function validate(value: unknown): Settings {
    const parsed = settings.safeParse(value);
    if (!parsed.success) throw new Error("Invalid settings. Check your configuration and try again.");
    return parsed.data;
}

// Project known settings only; the original Roon identity must never be copied.
export function fromLegacy(value: unknown): Settings {
    const old = z.object({ settings: z.object({
        hostname: z.string(),
        zone: z.enum(["main", "zone2"]).default("main"),
        setsource: z.string().optional(),
        maxVolumeMode: z.enum(["dynamic", "fixed"]).optional(),
        powerOffBothZones: z.boolean().optional(),
        audyssey: profile.optional(),
    }) }).safeParse(value);
    if (!old.success) throw new Error("Invalid legacy configuration");
    const s = old.data.settings;
    const main = s.zone === "main";
    return validate({ version: 1, receivers: [{
        id: "imported", host: s.hostname, transport: "telnet",
        audyssey: main && !!s.audyssey,
        zones: [{
            zone: s.zone, name: main ? "Main Zone" : "Zone 2",
            input: main && s.setsource ? s.setsource : undefined,
            maxVolumeMode: main ? s.maxVolumeMode : undefined,
            powerOffBoth: s.powerOffBothZones ?? false,
            profile: main ? s.audyssey : undefined,
        }],
    }] });
}
