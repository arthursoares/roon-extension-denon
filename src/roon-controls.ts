import { debuglog } from "node:util";
import type { Controller, Snapshot, Zone, ZoneConfig } from "./contracts";
import { volumeLimit } from "./volume-limit";

const log = debuglog("roon-avr");

export interface ControlHandle {
    destroy(): void;
    update_state(state: object): void;
}
export interface ControlService {
    new_device(device: object): ControlHandle;
}
export interface ControlRequest {
    send_complete(name: string, body?: object): void;
}

export type ControlKind = "volume" | "source";

// Conservative fallback if Roon has no published ceiling yet.
const DEFAULT_MAX_DB = 0;
const VOLUME_MIN_DB = -79.5;
const VOLUME_STEP_DB = 0.5;

export function controlKey(receiver: string, zone: Zone, kind: ControlKind): string {
    return `${receiver}:${zone}:${kind}`;
}

function live(snapshot: Snapshot | undefined): snapshot is Snapshot {
    return snapshot !== undefined && (snapshot.status === "ready" || snapshot.status === "degraded");
}

function read(controller: Controller, zone: Zone): Snapshot | undefined {
    try {
        return controller.snapshot(zone);
    } catch {
        return undefined;
    }
}

function volumeState(key: string, zone: ZoneConfig, snapshot: Snapshot) {
    const max = volumeLimit(zone, snapshot.maxDb);
    return {
        control_key: key,
        display_name: zone.name,
        volume_type: "db",
        volume_min: VOLUME_MIN_DB,
        volume_max: Math.max(max, VOLUME_MIN_DB),
        volume_value: snapshot.volumeDb as number,
        volume_step: VOLUME_STEP_DB,
        is_muted: snapshot.muted === true,
    };
}

function sourceStatus(zone: ZoneConfig, snapshot: Snapshot | undefined): string {
    if (!live(snapshot) || snapshot.power === undefined) return "indeterminate";
    if (!snapshot.power) return "standby";
    if (!zone.input) return "selected";
    if (snapshot.input === undefined) return "indeterminate";
    return snapshot.input.toUpperCase() === zone.input.toUpperCase() ? "selected" : "deselected";
}

function sourceState(key: string, zone: ZoneConfig, snapshot: Snapshot | undefined) {
    return {
        control_key: key,
        display_name: zone.name,
        supports_standby: true,
        status: sourceStatus(zone, snapshot),
    };
}

interface Entry {
    handle: ControlHandle;
    state: Record<string, unknown>;
    json: string;
}

export interface ControlsOptions {
    controllers: () => Controller[];
    volume: ControlService;
    source: ControlService;
    changed: () => void;
}

// Registered Roon controls outlive transient receiver outages. They are only
// removed when the receiver/zone leaves the configuration. Every write resolves
// the *current* controller and refuses to run while the receiver is not live,
// so a stale or offline state can never produce a false success.
export class Controls {
    private readonly entries = new Map<string, Entry>();
    private readonly subscriptions = new Map<Controller, () => void>();
    private active: Controller[] = [];
    private stopped = false;

    constructor(private readonly options: ControlsOptions) {}

    sync(): void {
        if (this.stopped) return;
        let list: Controller[];
        try {
            list = this.options.controllers();
        } catch {
            log("controller list unavailable; keeping current controls");
            return;
        }
        const seen = new Set<string>();
        const active: Controller[] = [];
        for (const controller of list) {
            const id = controller.config.id;
            if (seen.has(id)) {
                log("duplicate receiver id ignored");
                continue;
            }
            seen.add(id);
            active.push(controller);
        }
        this.active = active;

        for (const [controller, off] of this.subscriptions) {
            if (!active.includes(controller)) {
                this.quiet(off);
                this.subscriptions.delete(controller);
            }
        }

        const wanted = new Set<string>();
        for (const controller of active) {
            if (!this.subscriptions.has(controller)) {
                try {
                    const off = controller.subscribe((zone, snapshot) => this.apply(controller, zone, snapshot));
                    this.subscriptions.set(controller, off);
                } catch {
                    log("controller subscription failed");
                }
            }
            for (const zone of controller.config.zones) {
                wanted.add(controlKey(controller.config.id, zone.zone, "volume"));
                wanted.add(controlKey(controller.config.id, zone.zone, "source"));
                this.apply(controller, zone.zone);
            }
        }

        for (const [key, entry] of this.entries) {
            if (!wanted.has(key)) {
                this.quiet(() => entry.handle.destroy());
                this.entries.delete(key);
            }
        }
        this.options.changed();
    }

    stop(): void {
        if (this.stopped) return;
        this.stopped = true;
        for (const off of this.subscriptions.values()) this.quiet(off);
        this.subscriptions.clear();
        for (const entry of this.entries.values()) this.quiet(() => entry.handle.destroy());
        this.entries.clear();
        this.active = [];
    }

    private quiet(fn: () => void): void {
        try {
            fn();
        } catch {
            log("ignored cleanup failure");
        }
    }

    private apply(controller: Controller, zone: Zone, update?: Snapshot): void {
        if (this.stopped || !this.active.includes(controller)) return;
        const zoneConfig = controller.config.zones.find((z) => z.zone === zone);
        if (!zoneConfig) return;
        const snapshot = update ?? read(controller, zone);
        const id = controller.config.id;
        this.applyVolume(id, zoneConfig, snapshot);
        this.applySource(id, zoneConfig, snapshot);
        this.options.changed();
    }

    private applyVolume(id: string, zone: ZoneConfig, snapshot: Snapshot | undefined): void {
        const key = controlKey(id, zone.zone, "volume");
        const entry = this.entries.get(key);
        // Volume is only ever published from receiver-confirmed live state.
        if (!live(snapshot) || snapshot.volumeDb === undefined) return;
        if (!entry && !snapshot.capabilities.volume) return;
        const state = volumeState(key, zone, snapshot);
        if (entry) return this.push(entry, state);
        const device = {
            state,
            set_volume: (req: ControlRequest, mode: unknown, value: unknown) =>
                this.setVolume(req, id, zone.zone, key, mode, value),
            set_mute: (req: ControlRequest, mode: unknown) => this.setMute(req, id, zone.zone, mode),
        };
        this.register(key, this.options.volume, device, state);
    }

    private applySource(id: string, zone: ZoneConfig, snapshot: Snapshot | undefined): void {
        const key = controlKey(id, zone.zone, "source");
        const entry = this.entries.get(key);
        // Power/source control registers as soon as the zone is configured (even
        // with no input chosen); until the receiver is live it reports
        // "indeterminate" and every write is refused.
        const state = sourceState(key, zone, snapshot);
        if (entry) return this.push(entry, state);
        const device = {
            state,
            convenience_switch: (req: ControlRequest) => this.write(req, id, zone.zone, (c) => c.activate(zone.zone)),
            standby: (req: ControlRequest) => this.write(req, id, zone.zone, (c) => c.standby(zone.zone)),
        };
        this.register(key, this.options.source, device, state);
    }

    private register(
        key: string,
        service: ControlService,
        device: { state: Record<string, unknown> },
        state: Record<string, unknown>,
    ): void {
        try {
            const handle = service.new_device(device);
            this.entries.set(key, { handle, state: device.state, json: JSON.stringify(state) });
        } catch {
            log("control registration failed");
        }
    }

    private push(entry: Entry, state: Record<string, unknown>): void {
        // Offline transitions never reach here for volume (see applyVolume), so a
        // retained control keeps its last confirmed values until the receiver is back.
        const json = JSON.stringify(state);
        if (json === entry.json) return;
        entry.json = json;
        try {
            entry.handle.update_state(state);
        } catch {
            log("control update failed");
        }
    }

    private setVolume(req: ControlRequest, id: string, zone: Zone, key: string, mode: unknown, value: unknown): void {
        if (typeof value !== "number" || !Number.isFinite(value)) return this.fail(req);
        const max = Number(this.entries.get(key)?.state.volume_max);
        if (mode === "absolute") {
            const upper = Number.isFinite(max) ? max : DEFAULT_MAX_DB;
            const db = Math.min(Math.max(value, VOLUME_MIN_DB), upper);
            return this.write(req, id, zone, (c) => c.volume(zone, "absolute", db));
        }
        if (mode === "relative") return this.write(req, id, zone, (c) => c.volume(zone, "relative", value));
        if (mode === "relative_step") {
            return this.write(req, id, zone, (c) => c.volume(zone, "relative", value * VOLUME_STEP_DB));
        }
        this.fail(req);
    }

    private setMute(req: ControlRequest, id: string, zone: Zone, mode: unknown): void {
        const how = mode === "on" || mode === "mute" ? "on" : mode === "off" || mode === "unmute" ? "off" : mode === "toggle" ? "toggle" : undefined;
        if (how === undefined) return this.fail(req);
        this.write(req, id, zone, (c) => c.mute(zone, how));
    }

    private fail(req: ControlRequest): void {
        this.quiet(() => req.send_complete("Failed"));
    }

    private write(req: ControlRequest, id: string, zone: Zone, action: (c: Controller) => Promise<void>): void {
        let done = false;
        const finish = (ok: boolean) => {
            if (done) return;
            done = true;
            this.quiet(() => req.send_complete(ok ? "Success" : "Failed"));
        };
        const controller = this.stopped ? undefined : this.active.find((c) => c.config.id === id);
        if (!controller || !controller.config.zones.some((z) => z.zone === zone)) return finish(false);
        const snapshot = read(controller, zone);
        if (!snapshot || snapshot.status === "offline" || snapshot.status === "connecting") return finish(false);
        let pending: Promise<void>;
        try {
            pending = Promise.resolve(action(controller));
        } catch {
            return finish(false);
        }
        pending.then(
            () => finish(true),
            () => finish(false),
        );
    }
}
