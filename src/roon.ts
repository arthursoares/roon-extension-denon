import { debuglog } from "node:util";
import type { Controller, Profile, ReceiverConfig, Settings, Zone, ZoneConfig } from "./contracts";
import { copy } from "./roon-copy";
import { Controls, type ControlService } from "./roon-controls";

const log = debuglog("roon-avr");

export interface RoonOptions {
    controllers: () => Controller[];
    settings: () => Settings;
    save: (settings: Settings, dryRun: boolean) => void;
    loadState: () => object;
    saveState: (value: object) => void;
    paired: (online: boolean) => void;
}
export interface RoonHandle {
    refresh(): void;
    stop(): void;
}

interface RoonApiLike {
    init_services(services: { provided_services: unknown[] }): void;
    start_discovery(): void;
    stop_discovery(): void;
    disconnect_all?(): void;
}
interface SettingsLike {
    update_settings(layout: object): void;
}
interface StatusLike {
    set_status(message: string, isError: boolean): void;
}
interface SettingsRequest {
    send_complete(name: string, body?: object): void;
}
// Injectable for tests; the default resolves the installed Roon packages.
export interface RoonSdk {
    RoonApi: new (options: Record<string, unknown>) => RoonApiLike;
    Settings: new (roon: RoonApiLike, options: Record<string, unknown>) => SettingsLike;
    Status: new (roon: RoonApiLike) => StatusLike;
    VolumeControl: new (roon: RoonApiLike) => ControlService;
    SourceControl: new (roon: RoonApiLike) => ControlService;
}

function installedSdk(): RoonSdk {
    return {
        RoonApi: require("node-roon-api"),
        Settings: require("node-roon-api-settings"),
        Status: require("node-roon-api-status"),
        VolumeControl: require("node-roon-api-volume-control"),
        SourceControl: require("node-roon-api-source-control"),
    };
}

type Raw = Record<string, unknown>;
type DynamicVolume = "OFF" | "LIT" | "MED" | "HEV";
type Reference = 0 | 5 | 10 | 15;
type Transport = ReceiverConfig["transport"];
type MaxMode = "dynamic" | "fixed" | "custom";
// The form's "custom" mode is stored as a maxDb; ZoneConfig.maxVolumeMode holds only dynamic/fixed.

// The Roon form edits one zone of the first receiver at a time. Everything else
// in the stored settings (other receivers, the other zone, ports, input lists,
// other profile keys) is carried over untouched when a form is saved.
interface Form {
    name: string;
    host: string;
    transport: Transport;
    zone: Zone;
    input: string;
    maxVolumeMode: MaxMode;
    maximum: string;
    startup: string;
    both: boolean;
    restore: boolean;
    audyssey: boolean;
    dynamicEQ: boolean;
    dynamicVolume: DynamicVolume;
    referenceLevel: Reference;
}

const TRANSPORTS: Transport[] = ["telnet", "http"];
const ZONES: Zone[] = ["main", "zone2"];
const MAX_MODES: MaxMode[] = ["dynamic", "fixed", "custom"];
const DYNAMIC_VOLUME: DynamicVolume[] = ["OFF", "LIT", "MED", "HEV"];
const REFERENCE: Reference[] = [0, 5, 10, 15];
const FIRST_RECEIVER_ID = "receiver-1";
const INPUT_CODE = /^[A-Z0-9][A-Z0-9./_-]{0,30}$/;
const HOSTNAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
// Dropdown value that cannot collide with a receiver input code (no ":" allowed).
const CUSTOM_INPUT = ":custom";

// The original extension's input list (denon-client InputOptions), de-duplicated by
// code and keeping the legacy SMPLAY value so existing selections remain valid.
const STANDARD_INPUTS: ReadonlyArray<readonly [string, string]> = [
    ["AUX1", "Aux 1"],
    ["AUX2", "Aux 2"],
    ["BD", "Blu-ray"],
    ["CD", "CD"],
    ["SAT/CBL", "Satellite / Cable"],
    ["DVD", "DVD"],
    ["DOCK", "Dock"],
    ["GAME", "Game"],
    ["GAME2", "Game 2"],
    ["USB/IPOD", "iPod / USB"],
    ["MPLAY", "Media Player"],
    ["MXPORT", "M-XPort"],
    ["SMPLAY", "Media Player (legacy)"],
    ["NET", "Network"],
    ["NET/USB", "Network / USB"],
    ["TV", "TV Audio"],
    ["TUNER", "Tuner"],
    ["USB", "USB"],
    ["V.AUX", "V.Aux"],
    ["VDP", "VDP"],
];

function inputLabel(code: string): string {
    const known = STANDARD_INPUTS.find(([value]) => value === code);
    return known && known[1] !== code ? `${known[1]} (${code})` : code;
}

function isRecord(value: unknown): value is Raw {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isZone(value: unknown): value is Zone {
    return ZONES.includes(value as Zone);
}

// An explicitly configured input list is an allowlist (an empty one allows only
// "none", as validation does); absent means "any valid code".
function allowlist(settings: Settings): string[] | undefined {
    return settings.receivers[0]?.inputs;
}

function formFromSettings(settings: Settings, preferred?: Zone): Form {
    const receiver: ReceiverConfig | undefined = settings.receivers[0];
    const zone: ZoneConfig | undefined = receiver?.zones.find((z) => z.zone === preferred) ?? receiver?.zones[0];
    const zoneKind: Zone = zone?.zone ?? "main";
    return {
        name: zone?.name ?? (zoneKind === "zone2" ? copy.zone2 : copy.main),
        host: receiver?.host ?? "",
        transport: receiver?.transport ?? "telnet",
        zone: zoneKind,
        input: zone?.input ?? "",
        // A stored cap means custom; no mode and no cap is the controller's 0 dB default (fixed).
        maxVolumeMode: zone?.maxDb !== undefined ? "custom" : (zone?.maxVolumeMode ?? "fixed"),
        maximum: zone?.maxDb === undefined ? "" : String(zone.maxDb),
        startup: zone?.startupDb === undefined ? "" : String(zone.startupDb),
        both: zone?.powerOffBoth ?? false,
        restore: zone?.restore ?? false,
        audyssey: receiver?.audyssey ?? false,
        dynamicEQ: zone?.profile?.dynamicEQ ?? false,
        dynamicVolume: zone?.profile?.dynamicVolume ?? "OFF",
        referenceLevel: zone?.profile?.referenceLevel ?? 0,
    };
}

// How the input appears in the form: a dropdown choice plus the "Other" text box.
function inputChoice(code: string, allow: string[] | undefined): { input: string; customInput: string } {
    if (code === "") return { input: "", customInput: "" };
    if (allow || STANDARD_INPUTS.some(([value]) => value === code)) return { input: code, customInput: "" };
    return { input: CUSTOM_INPUT, customInput: code };
}

// Roon round-trips every key of `values`, so `editing` records which zone the
// form currently shows; a different `zone` on the next call means "switch".
function toValues(form: Form, allow: string[] | undefined): Raw {
    const { input, ...rest } = form;
    return { ...rest, ...inputChoice(input, allow), editing: form.zone };
}

interface Parsed {
    values: Raw;
    errors: Set<string>;
    form?: Form;
}

function decibels(value: unknown): string | undefined {
    if (value === "" || value === undefined || value === null) return "";
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    if (!Number.isFinite(n) || n < -79.5 || n > 0 || !Number.isInteger(n * 2)) return undefined;
    return String(n);
}

function requestedZone(raw: unknown): Zone | undefined {
    return isRecord(raw) && isZone(raw.zone) ? raw.zone : undefined;
}

function parseForm(current: Settings, raw: unknown): Parsed {
    const allow = allowlist(current);
    const base = toValues(formFromSettings(current, requestedZone(raw)), allow);
    const source = isRecord(raw) ? raw : {};
    const values: Raw = {};
    const errors = new Set<string>();

    const get = (key: string): unknown => (source[key] === undefined || source[key] === null ? base[key] : source[key]);
    const take = <T>(key: string, check: (value: unknown) => T | undefined, applies = true): T => {
        const value = get(key);
        values[key] = value;
        if (!applies) return base[key] as T;
        const out = check(value);
        if (out === undefined) errors.add(key);
        else values[key] = out;
        return out as T;
    };
    const text = (min: number, max: number, pattern: RegExp, fold: (v: string) => string) => (value: unknown) => {
        if (typeof value !== "string") return undefined;
        const v = fold(value.trim());
        return v.length >= min && v.length <= max && pattern.test(v) ? v : undefined;
    };
    const oneOf = <T>(list: readonly T[]) => (value: unknown) => list.find((item) => item === value);
    const bool = (value: unknown) => (typeof value === "boolean" ? value : undefined);

    const transport = take("transport", oneOf(TRANSPORTS));
    const zone = take("zone", oneOf(ZONES));
    const main = zone === "main";

    const name = take("name", text(1, 80, /^/, (v) => v));
    const host = take("host", text(1, 253, HOSTNAME, (v) => v.toLowerCase()));
    const both = take("both", bool);

    // Input: a dropdown code, none, or "Other" with a typed code (never with an allowlist).
    let input = "";
    values.input = get("input");
    values.customInput = get("customInput");
    if (main) {
        const selected = values.input;
        const typed = typeof values.customInput === "string" ? values.customInput : "";
        if (typeof selected !== "string") errors.add("input");
        else if (selected === CUSTOM_INPUT) {
            const code = typed.trim().toUpperCase();
            if (allow || !INPUT_CODE.test(code)) errors.add(allow ? "input" : "customInput");
            else input = code;
        } else if (selected !== "") {
            const code = selected.trim().toUpperCase();
            if (!INPUT_CODE.test(code) || (allow && !allow.includes(code))) errors.add("input");
            else input = code;
        }
        if (!errors.has("input") && !errors.has("customInput")) Object.assign(values, inputChoice(input, allow));
    }

    // Zone 2 is power-only: its volume/profile fields are hidden, so they are neither validated nor changed.
    const maxVolumeMode = take("maxVolumeMode", oneOf(MAX_MODES), main);
    const maximum = take(
        "maximum",
        (value) => {
            const out = decibels(value);
            return out === "" ? undefined : out; // a custom limit must be a real number
        },
        main && maxVolumeMode === "custom",
    );
    const startup = take("startup", decibels, main);
    const restore = take("restore", bool, main);
    const audyssey = take("audyssey", bool, main);
    const dynamicEQ = take("dynamicEQ", bool, main);
    const dynamicVolume = take("dynamicVolume", oneOf(DYNAMIC_VOLUME), main);
    const referenceLevel = take(
        "referenceLevel",
        (value) => oneOf(REFERENCE)(typeof value === "string" && value.trim() !== "" ? Number(value) : value),
        main,
    );
    if (main && startup !== "" && startup !== undefined) {
        const cap = maxVolumeMode === "custom" && maximum ? Number(maximum) : 0;
        if (Number(startup) > cap) errors.add("startup");
    }
    if (isZone(zone)) values.editing = zone;

    if (errors.size > 0) return { values, errors };
    return {
        values,
        errors,
        form: { name, host, transport, zone, input, maxVolumeMode, maximum, startup, both, restore, audyssey, dynamicEQ, dynamicVolume, referenceLevel },
    };
}

// Set an optional field, but never materialise a default the user did not choose.
function keep<T extends object, K extends keyof T>(target: T, key: K, value: T[K], shown: T[K]): void {
    if (target[key] === undefined && value === shown) return;
    target[key] = value;
}

function applyForm(current: Settings, form: Form): Settings {
    const next: Settings = JSON.parse(JSON.stringify(current));
    let receiver = next.receivers[0];
    if (!receiver) {
        receiver = { id: FIRST_RECEIVER_ID, host: form.host, transport: form.transport, zones: [] };
        next.receivers.push(receiver);
    }
    // With both zones configured the form edits exactly the selected one; with a
    // single zone, changing the zone converts that entry.
    let zone: ZoneConfig | undefined =
        receiver.zones.length >= 2 ? receiver.zones.find((z) => z.zone === form.zone) : receiver.zones[0];
    if (!zone) {
        zone = { zone: form.zone, name: form.name };
        receiver.zones.push(zone);
    }

    receiver.host = form.host;
    receiver.transport = form.transport;
    zone.zone = form.zone;
    zone.name = form.name;
    keep(zone, "powerOffBoth", form.both, false);

    if (form.zone === "zone2") {
        // Zone 2 is power-only: unsupported fields are omitted, not stored.
        delete zone.input;
        delete zone.startupDb;
        delete zone.restore;
        delete zone.profile;
        return next;
    }

    if (form.maxVolumeMode === "custom") {
        delete zone.maxVolumeMode;
        zone.maxDb = Number(form.maximum);
    } else {
        delete zone.maxDb;
        // "fixed" is the default; only write it where a mode was already stored.
        if (form.maxVolumeMode === "dynamic" || zone.maxVolumeMode !== undefined) zone.maxVolumeMode = form.maxVolumeMode;
    }
    if (form.input === "") delete zone.input;
    else zone.input = form.input;
    if (form.startup === "") delete zone.startupDb;
    else zone.startupDb = Number(form.startup);
    keep(zone, "restore", form.restore, false);

    // Audyssey is applied only when explicitly enabled, but the profile fields are
    // visible either way, so explicit edits are always stored (for later use) while
    // untouched or absent keys and multEQ are left exactly as they were. Stored
    // profiles are kept on every transport (HTTP applies them via short-lived Telnet).
    const shown = {
        dynamicEQ: zone.profile?.dynamicEQ ?? false,
        dynamicVolume: zone.profile?.dynamicVolume ?? "OFF",
        referenceLevel: zone.profile?.referenceLevel ?? 0,
    };
    const edits: Profile = {};
    if (form.dynamicEQ !== shown.dynamicEQ) edits.dynamicEQ = form.dynamicEQ;
    if (form.dynamicVolume !== shown.dynamicVolume) edits.dynamicVolume = form.dynamicVolume;
    if (form.referenceLevel !== shown.referenceLevel) edits.referenceLevel = form.referenceLevel;
    const edited = Object.keys(edits).length > 0;

    if (form.audyssey && receiver.audyssey !== true) {
        // Explicitly enabling: store the complete profile as shown (defaults included).
        zone.profile = { ...zone.profile, ...shown, ...edits };
    } else if (edited) {
        zone.profile = { ...zone.profile, ...edits };
    }
    if (form.audyssey) receiver.audyssey = true;
    // Inactive stored edits must not make the receiver look Audyssey-managed (degraded).
    else if (receiver.audyssey === true || edited) receiver.audyssey = false;
    return next;
}

function zoneText(controller: Controller | undefined, zone: Zone): string {
    if (!controller) return copy.offline;
    try {
        const status = controller.snapshot(zone).status;
        return status === "ready" ? copy.ready : status === "degraded" ? copy.degraded : copy.offline;
    } catch {
        return copy.offline;
    }
}

function withError<T extends object>(item: T, setting: string, errors: Set<string>): T {
    return errors.has(setting) ? { ...item, error: copy.invalid } : item;
}

function dropdown(
    setting: string,
    title: string,
    values: Array<{ title: string; value: unknown }>,
    errors: Set<string>,
    subtitle?: string,
) {
    return withError({ type: "dropdown", title, setting, values, ...(subtitle ? { subtitle } : {}) }, setting, errors);
}

function toggle(setting: string, title: string, errors: Set<string>, subtitle?: string) {
    return dropdown(
        setting,
        title,
        [
            { title: copy.enabled, value: true },
            { title: copy.disabled, value: false },
        ],
        errors,
        subtitle,
    );
}

function textField(setting: string, title: string, maxlength: number, errors: Set<string>) {
    return withError({ type: "string", title, setting, maxlength }, setting, errors);
}

interface LayoutContext {
    errors: Set<string>;
    allow: string[] | undefined;
    // The input genuinely stored for the displayed zone (never a rejected submission).
    stored: string;
    status: string;
    invalid: boolean;
}

function buildLayout(values: Raw, ctx: LayoutContext) {
    const { errors } = ctx;
    const zone = values.zone === "zone2" ? "zone2" : "main";
    const items: object[] = [{ type: "label", title: ctx.status }];
    if (ctx.invalid) items.push({ type: "label", title: copy.invalid });

    items.push(
        textField("host", copy.host, 253, errors),
        dropdown(
            "transport",
            copy.transport,
            TRANSPORTS.map((value) => ({ title: value.toUpperCase(), value })),
            errors,
        ),
        dropdown(
            "zone",
            copy.zone,
            [
                { title: copy.main, value: "main" },
                { title: copy.zone2, value: "zone2" },
            ],
            errors,
        ),
        textField("name", copy.name, 80, errors),
        dropdown(
            "both",
            copy.both,
            [
                { title: copy.allZones, value: true },
                { title: copy.selectedZone, value: false },
            ],
            errors,
        ),
    );
    if (zone === "zone2") return { values, layout: items, has_error: ctx.invalid || errors.size > 0 };

    items.push(
        dropdown(
            "maxVolumeMode",
            copy.maxVolumeMode,
            [
                { title: copy.dynamic, value: "dynamic" },
                { title: copy.fixed, value: "fixed" },
                { title: copy.custom, value: "custom" },
            ],
            errors,
        ),
    );
    if (values.maxVolumeMode === "custom") items.push(textField("maximum", copy.customLimit, 5, errors));
    items.push(textField("startup", copy.startup, 5, errors), toggle("restore", copy.restore, errors));

    items.push({
        type: "group",
        title: copy.audyssey,
        items: [
            toggle("audyssey", copy.applyProfile, errors, values.transport === "http" ? copy.httpProfile : undefined),
            dropdown(
                "dynamicEQ",
                copy.dynamicEQ,
                [
                    { title: copy.off, value: false },
                    { title: copy.on, value: true },
                ],
                errors,
            ),
            dropdown(
                "dynamicVolume",
                copy.dynamicVolume,
                [
                    { title: copy.off, value: "OFF" },
                    { title: copy.light, value: "LIT" },
                    { title: copy.medium, value: "MED" },
                    { title: copy.heavy, value: "HEV" },
                ],
                errors,
            ),
            dropdown(
                "referenceLevel",
                copy.referenceLevel,
                REFERENCE.map((value) => ({ title: `${value} dB`, value })),
                errors,
            ),
        ],
    });

    // With an allowlist only listed codes are offered (plus the genuinely stored
    // one, so a legacy value stays visible); otherwise the standard list plus
    // "Other" with free text. Submitted-but-rejected input is never offered.
    const selected = typeof values.input === "string" ? values.input : "";
    const choices = ctx.allow
        ? [...new Set([...ctx.allow, ...(ctx.stored ? [ctx.stored] : [])])].map((code) => ({
              title: inputLabel(code),
              value: code,
          }))
        : [
              ...STANDARD_INPUTS.map(([code]) => ({ title: inputLabel(code), value: code })),
              { title: copy.custom, value: CUSTOM_INPUT },
          ];
    items.push(dropdown("input", copy.input, [{ title: copy.disabled, value: "" }, ...choices], errors));
    if (!ctx.allow && selected === CUSTOM_INPUT) items.push(textField("customInput", copy.customInput, 31, errors));

    return { values, layout: items, has_error: ctx.invalid || errors.size > 0 };
}

export function startRoon(options: RoonOptions, sdk: RoonSdk = installedSdk()): RoonHandle {
    let pairedCore: string | undefined;
    let stopped = false;
    let lastStatus = "";

    const quiet = (fn: () => void): void => {
        try {
            fn();
        } catch {
            log("ignored callback failure");
        }
    };

    const roon = new sdk.RoonApi({
        extension_id: "io.github.arthursoares.roon-extension-denon-marantz",
        display_name: "Denon & Marantz AVR Control",
        display_version: "0.1.0",
        publisher: "Arthur Soares",
        email: "arthursoares@users.noreply.github.com",
        // Core messages contain the pairing token; never let the SDK print them.
        log_level: "none",
        // Failures must propagate: silently treating a failed read as "no state"
        // would make Roon issue a new identity and drop the zone's bindings.
        get_persisted_state: () => {
            const state = options.loadState();
            if (!isRecord(state)) throw new Error("Invalid persisted Roon state");
            return JSON.parse(JSON.stringify(state));
        },
        set_persisted_state: (state: object) => options.saveState(state),
        core_paired: (core?: { core_id?: string }) => {
            pairedCore = core?.core_id;
            log("core paired");
            quiet(() => options.paired(true));
        },
        core_unpaired: (core?: { core_id?: string }) => {
            // node-roon-api reports every lost core; only the paired one matters.
            if (core?.core_id && pairedCore && core.core_id !== pairedCore) return;
            pairedCore = undefined;
            log("core unpaired");
            quiet(() => options.paired(false));
        },
    });

    const readControllers = (): Controller[] => {
        try {
            return options.controllers();
        } catch {
            return [];
        }
    };

    const status = new sdk.Status(roon);
    const updateStatus = (): void => {
        const lines: string[] = [];
        let healthy = true;
        const controllers = readControllers();
        for (const controller of controllers) {
            for (const zone of controller.config.zones) {
                const text = zoneText(controller, zone.zone);
                if (text !== copy.ready) healthy = false;
                lines.push(`${zone.name}: ${text}`);
            }
        }
        const message = lines.length > 0 ? lines.join("; ") : copy.unconfigured;
        const isError = lines.length > 0 && !healthy;
        const signature = `${isError}|${message}`;
        if (signature === lastStatus) return;
        lastStatus = signature;
        quiet(() => status.set_status(message, isError));
    };

    const context = (settings: Settings, errors: Set<string>, invalid: boolean, shown?: Zone): LayoutContext => {
        const receiver = settings.receivers[0];
        const zone = receiver?.zones.find((z) => z.zone === shown) ?? receiver?.zones[0];
        const controller = receiver ? readControllers().find((c) => c.config.id === receiver.id) : undefined;
        return {
            errors,
            invalid,
            // Only an explicitly configured list restricts the choices (it is also
            // what validation enforces). Observed/discovered inputs may be partial
            // (e.g. HTTP fallback), so they never restrict the standard list.
            allow: allowlist(settings),
            stored: zone?.input ?? "",
            status: !receiver || !zone ? copy.unconfigured : zoneText(controller, zone.zone),
        };
    };

    const emptySettings = (): Settings => ({ version: 1, receivers: [] });

    const settingsService: SettingsLike = new sdk.Settings(roon, {
        // Read-only: no probing, no saving, no network.
        get_settings: (cb: (layout: object) => void) => {
            let settings: Settings;
            let invalid = false;
            try {
                settings = options.settings();
            } catch {
                settings = emptySettings();
                invalid = true;
            }
            cb(buildLayout(toValues(formFromSettings(settings), allowlist(settings)), context(settings, new Set(), invalid)));
        },
        save_settings: (req: SettingsRequest, isDryRun: unknown, submitted: unknown) => {
            const complete = (name: string, layout: object): void => quiet(() => req.send_complete(name, { settings: layout }));
            const dryRun = isDryRun === true;
            let settings: Settings;
            try {
                settings = options.settings();
            } catch {
                return complete("NotValid", buildLayout({}, context(emptySettings(), new Set(), true)));
            }
            const raw = isRecord(submitted) ? submitted.values : undefined;

            // Both zones configured: the zone dropdown selects which one is edited.
            // Selecting another zone loads that zone's stored values (nothing is
            // saved, so the previous zone is never overwritten by hidden fields).
            // A dry run just reloads; a real save is refused (NotValid) rather than
            // reporting a Success that saved nothing, and the reloaded form can be
            // resubmitted because it now names the target zone as the one edited.
            const target = requestedZone(raw);
            const editing = isRecord(raw) && isZone(raw.editing) ? raw.editing : undefined;
            if (
                target &&
                editing &&
                target !== editing &&
                (settings.receivers[0]?.zones.length ?? 0) >= 2 &&
                settings.receivers[0]?.zones.some((z) => z.zone === target)
            ) {
                const loaded = toValues(formFromSettings(settings, target), allowlist(settings));
                // Receiver-level fields are shared by both zones, so keep what was typed.
                for (const key of ["host", "transport"]) {
                    if (isRecord(raw) && raw[key] !== undefined && raw[key] !== null) loaded[key] = raw[key];
                }
                const layout = buildLayout(loaded, context(settings, new Set(), !dryRun, target));
                return complete(dryRun ? "Success" : "NotValid", layout);
            }

            const parsed = parseForm(settings, raw);
            const shown = isZone(parsed.values.zone) ? parsed.values.zone : undefined;
            const invalidLayout = (errors: Set<string>, values: Raw, general: boolean): void =>
                complete("NotValid", buildLayout(values, context(settings, errors, general, shown)));

            if (!parsed.form) return invalidLayout(parsed.errors, parsed.values, true);
            const next = applyForm(settings, parsed.form);
            try {
                options.save(next, dryRun);
            } catch {
                // The host application owns final validation (e.g. unique hosts).
                return invalidLayout(new Set(), parsed.values, true);
            }
            const layout = buildLayout(parsed.values, context(next, new Set(), false, shown));
            complete("Success", layout);
            if (!dryRun) quiet(() => settingsService.update_settings(layout));
        },
    });

    const volume = new sdk.VolumeControl(roon);
    const source = new sdk.SourceControl(roon);
    roon.init_services({ provided_services: [status, settingsService, volume, source] });

    // Controls reads the raw list so a transient failure keeps registered controls.
    const controls = new Controls({ controllers: options.controllers, volume, source, changed: updateStatus });
    controls.sync();
    updateStatus();
    roon.start_discovery();

    return {
        refresh: () => {
            if (stopped) return;
            controls.sync();
            updateStatus();
        },
        stop: () => {
            if (stopped) return;
            stopped = true;
            controls.stop();
            quiet(() => roon.stop_discovery());
            quiet(() => roon.disconnect_all?.());
        },
    };
}
