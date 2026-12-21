import { CommandQueue } from "./command-queue.js";
import type {
    Capabilities,
    Change,
    Controller,
    Observed,
    ReceiverConfig,
    Snapshot,
    Transport,
    Zone,
    ZoneConfig,
} from "./contracts.js";
import { volumeLimit } from "./volume-limit.js";
import {
    OBSERVED_KEYS,
    RESTORE_KEYS,
    PROFILE_KEYS,
    definedProfileKeys,
    makeChange,
    type ProfileKey,
    type RestoreKey,
    type RestoreState,
} from "./profiles.js";

export { QueueFullError } from "./command-queue.js";

export interface ControllerOptions {
    /** Delay between background polls once connected (default 5000). */
    pollMs?: number;
    /** Base reconnect delay; doubles per failed attempt up to 60 s (default 2000). */
    retryMs?: number;
    /** Timeout for opening a transport and for a zone to become ready after power-on (default 30000). */
    readyMs?: number;
    /** Max pending queued commands (default 64). */
    maxQueue?: number;
}

/** Thrown inside work that belongs to a connection session that has ended. */
export class StaleSessionError extends Error {
    constructor() {
        super("receiver session ended");
        this.name = "StaleSessionError";
    }
}

const MAX_FOLDED_VOLUME_OPS = 256;
const MIN_DB = -80;
const MAX_BACKOFF_MS = 60_000;

interface VolumeOp {
    mode: "absolute" | "relative";
    db: number;
}

type Op =
    | { kind: "volume"; zone: Zone; ops: VolumeOp[] }
    | { kind: "mute"; zone: Zone; mode: "on" | "off" | "toggle" }
    | { kind: "activate"; zone: Zone }
    | { kind: "standby"; zone: Zone }
    | { kind: "poll" };

interface Session {
    epoch: number;
    transport: Transport;
}

interface RestoreRecord {
    epoch: number;
    /** Input the zone was actually on when the profile was applied; undefined = unknown (never restore). */
    activatedInput?: string;
    previous: RestoreState;
    applied: RestoreState;
}

type Listener = (zone: Zone, state: Snapshot) => void;

function offlineSnapshot(): Snapshot {
    return { status: "offline", capabilities: { volume: false, audyssey: false } };
}

function cloneSnapshot(s: Snapshot): Snapshot {
    const capabilities: Capabilities = { ...s.capabilities };
    if (s.capabilities.inputs) capabilities.inputs = [...s.capabilities.inputs];
    return { ...s, capabilities };
}

function signature(s: Snapshot): string {
    const { lastSeen: _ignored, ...rest } = s;
    return JSON.stringify(rest);
}

function message(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function mergeVolume(tail: Op, incoming: Op): Op | undefined {
    if (tail.kind !== "volume" || incoming.kind !== "volume" || tail.zone !== incoming.zone) return undefined;
    // An absolute target makes all earlier volume ops irrelevant.
    if (incoming.ops[0]?.mode === "absolute") return incoming;
    if (tail.ops.length + incoming.ops.length > MAX_FOLDED_VOLUME_OPS) return undefined;
    return { kind: "volume", zone: tail.zone, ops: [...tail.ops, ...incoming.ops] };
}

export class ReceiverController implements Controller {
    readonly config: ReceiverConfig;

    private readonly pollMs: number;
    private readonly retryMs: number;
    private readonly readyMs: number;
    private readonly readyPollMs: number;
    private readonly maxQueue: number;

    private readonly snaps = new Map<Zone, Snapshot>();
    private readonly zoneConfigs = new Map<Zone, ZoneConfig>();
    private readonly listeners = new Set<Listener>();
    private readonly records = new Map<Zone, RestoreRecord>();
    private readonly originallyOn = new Set<Zone>();
    private readonly sleepers = new Set<() => void>();
    private readonly closedTransports = new WeakSet<Transport>();

    private started = false;
    private epoch = 0;
    private session: Session | undefined;
    private queue: CommandQueue<Op> | undefined;
    private pollTimer: ReturnType<typeof setTimeout> | undefined;
    private retryTimer: ReturnType<typeof setTimeout> | undefined;
    private attempts = 0;

    constructor(
        config: ReceiverConfig,
        private readonly factory: () => Transport,
        options: ControllerOptions = {},
    ) {
        this.config = config;
        this.pollMs = options.pollMs ?? 5000;
        this.retryMs = options.retryMs ?? 2000;
        this.readyMs = options.readyMs ?? 30_000;
        this.readyPollMs = Math.min(500, Math.max(5, Math.round(this.readyMs / 20)));
        this.maxQueue = options.maxQueue ?? 64;
        for (const z of config.zones) {
            this.zoneConfigs.set(z.zone, z);
            this.snaps.set(z.zone, offlineSnapshot());
        }
    }

    // ---- Controller API -------------------------------------------------

    start(): void {
        if (this.started) return;
        this.started = true;
        this.attempts = 0;
        this.beginConnect();
    }

    stop(): void {
        this.started = false;
        this.epoch++;
        this.originallyOn.clear();
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        this.teardown(new Error("controller stopped"), undefined);
    }

    snapshot(zone: Zone): Snapshot {
        const s = this.snaps.get(zone);
        return s ? cloneSnapshot(s) : offlineSnapshot();
    }

    subscribe(update: Listener): () => void {
        this.listeners.add(update);
        return () => {
            this.listeners.delete(update);
        };
    }

    volume(zone: Zone, mode: "absolute" | "relative", db: number): Promise<void> {
        if (mode !== "absolute" && mode !== "relative") return Promise.reject(new Error(`invalid volume mode ${String(mode)}`));
        if (typeof db !== "number" || !Number.isFinite(db)) return Promise.reject(new Error("volume must be a finite number"));
        return this.submit({ kind: "volume", zone, ops: [{ mode, db }] });
    }

    mute(zone: Zone, mode: "on" | "off" | "toggle"): Promise<void> {
        if (mode !== "on" && mode !== "off" && mode !== "toggle") return Promise.reject(new Error(`invalid mute mode ${String(mode)}`));
        return this.submit({ kind: "mute", zone, mode });
    }

    activate(zone: Zone): Promise<void> {
        return this.submit({ kind: "activate", zone });
    }

    standby(zone: Zone): Promise<void> {
        return this.submit({ kind: "standby", zone });
    }

    // ---- Connection lifecycle ------------------------------------------

    private beginConnect(): void {
        const epoch = ++this.epoch;
        for (const zone of this.snaps.keys()) {
            this.mutate(zone, (s) => {
                s.status = "connecting";
                delete s.warning;
            });
        }
        void this.connect(epoch);
    }

    private async connect(epoch: number): Promise<void> {
        let transport: Transport | undefined;
        try {
            transport = this.factory();
            const t = transport;
            this.session = { epoch, transport: t };
            await this.withTimeout(
                t.open(
                    (zone, state) => this.onUpdate(epoch, zone, state),
                    () => this.connectionLost(epoch, new Error("transport reported connection lost")),
                ),
                this.readyMs,
                "opening receiver connection",
            );
            this.assertEpoch(epoch);
            // Reconnect is read-only: observe, never replay writes.
            for (const zone of this.snaps.keys()) {
                const observed = await t.read(zone);
                this.assertEpoch(epoch);
                this.observe(zone, observed, true);
            }
            this.refreshCapabilities(t);
            this.attempts = 0;
            const session = this.session;
            this.queue = new CommandQueue<Op>((op) => this.execute(session, op), this.maxQueue, mergeVolume);
            for (const zone of this.snaps.keys()) {
                this.mutate(zone, (s) => {
                    s.status = "ready";
                    delete s.warning;
                });
            }
            this.schedulePoll(epoch);
        } catch (err) {
            if (epoch !== this.epoch) {
                if (transport) this.closeTransport(transport);
                return;
            }
            this.connectionLost(epoch, err);
        }
    }

    private connectionLost(epoch: number, err: unknown): void {
        if (epoch !== this.epoch || !this.started) return;
        this.epoch++;
        this.teardown(new Error(`receiver connection lost: ${message(err)}`), message(err));
        const delay = Math.min(this.retryMs * 2 ** Math.min(this.attempts, 16), Math.max(this.retryMs, MAX_BACKOFF_MS));
        this.attempts++;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            if (this.started) this.beginConnect();
        }, delay);
        this.retryTimer.unref?.();
    }

    private teardown(reason: Error, warning: string | undefined): void {
        if (this.pollTimer) clearTimeout(this.pollTimer);
        this.pollTimer = undefined;
        const queue = this.queue;
        this.queue = undefined;
        queue?.close(reason);
        const session = this.session;
        this.session = undefined;
        if (session) this.closeTransport(session.transport);
        this.records.clear();
        for (const wake of [...this.sleepers]) wake();
        for (const zone of this.snaps.keys()) {
            this.mutate(zone, (s) => {
                s.status = "offline";
                if (warning !== undefined) s.warning = warning;
                else delete s.warning;
            });
        }
    }

    private closeTransport(t: Transport): void {
        if (this.closedTransports.has(t)) return;
        this.closedTransports.add(t);
        try {
            t.close();
        } catch {
            // closing is best effort
        }
    }

    private onUpdate(epoch: number, zone: Zone, state: Observed): void {
        if (epoch !== this.epoch) return;
        this.observe(zone, state);
    }

    private schedulePoll(epoch: number): void {
        if (epoch !== this.epoch) return;
        this.pollTimer = setTimeout(() => {
            this.pollTimer = undefined;
            void this.poll(epoch);
        }, this.pollMs);
        this.pollTimer.unref?.();
    }

    private async poll(epoch: number): Promise<void> {
        const queue = this.queue;
        if (epoch !== this.epoch || !queue) return;
        try {
            await queue.push({ kind: "poll" });
        } catch {
            // a failed poll already triggered reconnect; a full queue just skips this round
        }
        this.schedulePoll(epoch);
    }

    // ---- Command submission / execution --------------------------------

    private submit(op: Op): Promise<void> {
        const queue = this.queue;
        if (op.kind !== "poll" && !this.zoneConfigs.has(op.zone)) {
            return Promise.reject(new Error(`unknown zone ${String(op.zone)}`));
        }
        if (!queue) return Promise.reject(new Error(`receiver ${this.config.id} is not connected`));
        return queue.push(op);
    }

    private async execute(session: Session, op: Op): Promise<void> {
        this.live(session);
        switch (op.kind) {
            case "poll":
                return this.doPoll(session);
            case "volume":
                return this.doVolume(session, op.zone, op.ops);
            case "mute":
                return this.doMute(session, op.zone, op.mode);
            case "activate":
                return this.doActivate(session, op.zone);
            case "standby":
                return this.doStandby(session, op.zone);
        }
    }

    private async doPoll(session: Session): Promise<void> {
        try {
            for (const zone of this.snaps.keys()) {
                const observed = await session.transport.read(zone);
                this.live(session);
                this.observe(zone, observed, true);
            }
            this.refreshCapabilities(session.transport);
        } catch (err) {
            if (err instanceof StaleSessionError) throw err;
            this.connectionLost(session.epoch, err);
            throw err;
        }
    }

    private async doVolume(session: Session, zone: Zone, ops: VolumeOp[]): Promise<void> {
        const state = await this.read(session, zone);
        if (this.requirePower(zone, state) === false) throw new Error(`${zone} is in standby; volume not changed`);
        const cap = this.capFor(zone);
        let volume = state.volumeDb;
        for (const op of ops) {
            if (op.mode === "absolute") {
                volume = this.clampDb(op.db, cap);
            } else {
                if (volume === undefined) throw new Error(`${zone} volume unknown; cannot apply relative change`);
                volume = this.clampDb(volume + op.db, cap);
            }
        }
        if (volume === undefined || volume === state.volumeDb) return;
        await this.write(session, zone, makeChange("volumeDb", volume));
    }

    private async doMute(session: Session, zone: Zone, mode: "on" | "off" | "toggle"): Promise<void> {
        let target = mode === "on";
        if (mode === "toggle" || mode === "off") {
            const state = await this.read(session, zone);
            if (mode === "toggle") {
                if (state.muted === undefined) throw new Error(`${zone} mute state unknown; refusing to toggle`);
                target = !state.muted;
            }
            if (!target) {
                if (this.requirePower(zone, state) === false) throw new Error(`${zone} is in standby; mute not changed`);
                if (session.transport.capabilities(zone).volume) {
                    // Never unmute blind, or into a volume above the safe cap.
                    if (state.volumeDb === undefined) throw new Error(`${zone} volume unknown; refusing to unmute`);
                    const cap = this.capFor(zone);
                    if (state.volumeDb > cap) await this.write(session, zone, makeChange("volumeDb", this.clampDb(cap, cap)));
                }
            }
        }
        const result = await this.write(session, zone, makeChange("muted", target));
        if (!(await this.confirm(session, zone, "muted", target, result))) throw new Error(`${zone} mute not confirmed by receiver`);
    }

    private async doActivate(session: Session, zone: Zone): Promise<void> {
        const cfg = this.zoneConfigs.get(zone)!;
        let state = await this.read(session, zone);
        const wasOn = this.requirePower(zone, state);
        let record: RestoreRecord | undefined;
        if (cfg.restore && wasOn) {
            this.originallyOn.add(zone);
            record = this.recordFor(zone, session.epoch, state);
        }

        if (!wasOn) {
            // The power write response is not proof of readiness (it may carry only {power}).
            await this.write(session, zone, makeChange("power", true));
            state = await this.waitReady(session, zone);
            state = await this.applyStartupVolume(session, zone, cfg, state);
        }

        if (cfg.input !== undefined && state.input !== cfg.input) {
            const previous = state.input;
            await this.write(session, zone, makeChange("input", cfg.input));
            // Fresh read: verifies the input and refreshes per-input Audyssey values.
            state = await this.read(session, zone);
            if (state.input !== cfg.input) {
                throw new Error(`${zone} input ${cfg.input} not confirmed (receiver reports ${String(state.input)}); profile skipped`);
            }
            this.track(record, "input", previous, cfg.input);
        }

        // Remember the input the profile is applied on (even if we did not switch it).
        if (record) record.activatedInput = state.input;

        const warnings: string[] = [];
        const keys = definedProfileKeys(cfg.profile);
        // An explicitly disabled Audyssey integration skips quietly: no warning, no degradation, no socket.
        if (keys.length > 0 && this.config.audyssey !== false) {
            const transport = session.transport;
            if (zone === "main" && transport.beginProfile) {
                await this.applyProfileSession(session, zone, cfg, state, record, warnings);
            } else if (!transport.capabilities(zone).audyssey) {
                warnings.push("profile skipped: Audyssey control unavailable");
            } else {
                for (const key of keys) {
                    const want = cfg.profile![key]!;
                    try {
                        if (state[key] === want) continue;
                        const previous = state[key];
                        const result = await this.write(session, zone, makeChange(key, want));
                        if (!(await this.confirm(session, zone, key, want, result))) throw new Error("not confirmed by receiver");
                        this.track(record, key, previous, want);
                    } catch (err) {
                        if (err instanceof StaleSessionError) throw err;
                        warnings.push(`${key}: ${message(err)}`);
                    }
                }
            }
        }
        this.setWarning(zone, warnings.length > 0 ? `profile incomplete: ${warnings.join("; ")}` : undefined);
    }

    private async doStandby(session: Session, zone: Zone): Promise<void> {
        const cfg = this.zoneConfigs.get(zone)!;
        const state = await this.read(session, zone);
        const zoneOn = this.requirePower(zone, state);

        // Activation found this zone already on (someone else may be using it):
        // never power it off. Restore only when nothing changed behind our back.
        if (cfg.restore && this.originallyOn.has(zone) && zoneOn) {
            const record = this.records.get(zone);
            this.originallyOn.delete(zone);
            this.records.delete(zone);
            if (record && record.epoch === session.epoch && this.untouched(record, state)) {
                const warnings = await this.restore(session, zone, record, state);
                this.setWarning(zone, warnings.length > 0 ? `restore incomplete: ${warnings.join("; ")}` : undefined);
            }
            return;
        }

        // powerOffBoth addresses both physical zones, even if only one is exposed.
        // Preflight every target first: unknown power is not "off", and nothing is written until all are known.
        const targets: Zone[] = cfg.powerOffBoth ? ["zone2", "main"] : [zone];
        const on = new Map<Zone, boolean>();
        for (const target of targets) {
            const current = target === zone ? state : await this.read(session, target);
            on.set(target, this.requirePower(target, current));
        }
        let failure: unknown;
        for (const target of targets) {
            if (on.get(target) !== true) continue; // only ever power OFF zones that are on
            try {
                await this.write(session, target, makeChange("power", false));
            } catch (err) {
                if (err instanceof StaleSessionError) throw err;
                if (this.snaps.has(target)) failure ??= err;
            }
        }
        if (failure !== undefined) throw failure;
        this.setWarning(zone, undefined);
    }

    // ---- Restore bookkeeping -------------------------------------------

    // Keep an existing record only if the zone still looks exactly as we left it; otherwise start over.
    private recordFor(zone: Zone, epoch: number, state: Observed): RestoreRecord {
        const existing = this.records.get(zone);
        if (existing && existing.epoch === epoch && existing.activatedInput !== undefined && state.input === existing.activatedInput && this.untouched(existing, state)) {
            return existing;
        }
        const record: RestoreRecord = { epoch, previous: {}, applied: {} };
        this.records.set(zone, record);
        return record;
    }

    /** Power must be confirmed by the fresh read; a partial read without it is refused. */
    private requirePower(zone: Zone, state: Observed): boolean {
        if (typeof state.power !== "boolean") throw new Error(`${zone} power state unknown; refusing to act`);
        return state.power;
    }

    private track(record: RestoreRecord | undefined, key: RestoreKey, previous: unknown, applied: string | number | boolean): void {
        if (!record) return;
        if (!(key in record.previous) && previous !== undefined) {
            record.previous[key] = previous as string | number | boolean;
        }
        record.applied[key] = applied;
    }

    // True only when the zone is still on the input we activated and nothing we applied was changed since.
    // An unknown/missing/different input blocks restore entirely (profile values are per input).
    // Unobservable profile values are not "manual" but are never restored.
    private untouched(record: RestoreRecord, state: Observed): boolean {
        if (record.activatedInput === undefined || state.input !== record.activatedInput) return false;
        return RESTORE_KEYS.every((key) => {
            if (!(key in record.applied)) return true;
            const current = state[key];
            if (current === undefined) return key !== "input";
            return current === record.applied[key];
        });
    }

    /**
     * Runs `work` inside the transport's short-lived profile session. The session is opened only
     * for a known source, must read back exactly that source with power on, and is always ended
     * (cancellation and errors included). Failures are optional warnings: no reconnect, no retry.
     */
    private async profileSession(
        session: Session,
        source: string,
        label: string,
        warnings: string[],
        work: (fresh: Observed) => Promise<boolean>,
    ): Promise<boolean> {
        const transport = session.transport;
        if (!transport.beginProfile) return false;
        this.live(session);
        try {
            const fresh = await transport.beginProfile(source);
            this.live(session);
            if (fresh.input !== source || fresh.power !== true) {
                warnings.push(`${label}: profile session did not confirm source ${source} with power on`);
                return false;
            }
            return await work(fresh);
        } catch (err) {
            this.live(session); // a late rejection after cancellation is stale, not a warning
            warnings.push(`${label}: profile session unavailable: ${message(err)}`);
            return false;
        } finally {
            try {
                transport.endProfile?.();
            } catch {
                // best effort
            }
        }
    }

    /** One profile write inside a session: no recovery read, no retry. "ambiguous" means the write threw. */
    private async writeProfileKey(
        session: Session,
        zone: Zone,
        key: ProfileKey,
        value: string | number | boolean,
        warnings: string[],
    ): Promise<"ok" | "unconfirmed" | "ambiguous"> {
        this.live(session);
        try {
            const result = await session.transport.write(zone, makeChange(key, value));
            this.live(session);
            this.observe(zone, result);
            if (result[key] === value) return "ok";
            warnings.push(`${key}: not confirmed by receiver`);
            return "unconfirmed";
        } catch (err) {
            this.live(session);
            warnings.push(`${key}: ${message(err)}`);
            return "ambiguous";
        }
    }

    private async applyProfileSession(
        session: Session,
        zone: Zone,
        cfg: ZoneConfig,
        state: Observed,
        record: RestoreRecord | undefined,
        warnings: string[],
    ): Promise<void> {
        const source = state.input;
        if (typeof source !== "string" || source === "") {
            warnings.push("profile skipped: source unknown");
            return;
        }
        await this.profileSession(session, source, "profile", warnings, async (fresh) => {
            for (const key of definedProfileKeys(cfg.profile)) {
                const want = cfg.profile![key]!;
                const current = fresh[key];
                if (current === undefined) {
                    warnings.push(`${key}: readback unavailable; skipped`);
                    continue;
                }
                if (current === want) continue;
                const outcome = await this.writeProfileKey(session, zone, key, want, warnings);
                if (outcome === "ambiguous") break;
                if (outcome === "ok") this.track(record, key, current, want);
            }
            return true;
        });
    }

    private async restore(session: Session, zone: Zone, record: RestoreRecord, state: Observed): Promise<string[]> {
        const warnings: string[] = [];
        const appliedProfile = PROFILE_KEYS.filter((k) => k in record.applied);
        const sessioned = zone === "main" && session.transport.beginProfile !== undefined && appliedProfile.length > 0;

        if (sessioned) {
            const ok = await this.restoreProfileSession(session, zone, record, appliedProfile, warnings);
            // Fail closed: if the profile cannot be verified or restored cleanly, nothing else (input) is touched.
            if (!ok) return warnings;
        }

        // Profile first (it was applied on the activated input), input last.
        const order: RestoreKey[] = [...(sessioned ? [] : PROFILE_KEYS), "input"];
        for (const key of order) {
            if (!(key in record.applied)) continue;
            const previous = record.previous[key];
            if (previous === undefined || state[key] === undefined) continue;
            try {
                await this.write(session, zone, makeChange(key, previous));
            } catch (err) {
                if (err instanceof StaleSessionError) throw err;
                warnings.push(`${key}: ${message(err)}`);
            }
        }
        return warnings;
    }

    // False when the guard fails (source/profile unavailable or changed) or a write was ambiguous.
    private restoreProfileSession(
        session: Session,
        zone: Zone,
        record: RestoreRecord,
        keys: readonly ProfileKey[],
        warnings: string[],
    ): Promise<boolean> {
        const source = record.activatedInput;
        if (source === undefined) {
            warnings.push("restore skipped: activated source unknown");
            return Promise.resolve(false);
        }
        return this.profileSession(session, source, "restore", warnings, async (fresh) => {
            // Confirm readback of everything we applied before touching the profile.
            const verified: ProfileKey[] = [];
            for (const key of keys) {
                const current = fresh[key];
                if (current === undefined) {
                    warnings.push(`${key}: readback unavailable; skipped`);
                } else if (current !== record.applied[key]) {
                    warnings.push(`restore skipped: ${key} changed`);
                    return false;
                } else {
                    verified.push(key);
                }
            }
            if (verified.length === 0) return false;
            for (const key of verified) {
                const previous = record.previous[key];
                if (previous === undefined) continue;
                const outcome = await this.writeProfileKey(session, zone, key, previous, warnings);
                if (outcome === "ambiguous") return false;
            }
            return true;
        });
    }

    // ---- Volume safety -------------------------------------------------

    private capFor(zone: Zone): number {
        const zoneConfig = this.zoneConfigs.get(zone);
        if (!zoneConfig) throw new Error(`unknown zone ${String(zone)}`);
        const limit = volumeLimit(zoneConfig, this.snaps.get(zone)?.maxDb);
        if (typeof limit !== "number" || !Number.isFinite(limit)) throw new Error(`${zone} volume limit unavailable`);
        return limit;
    }

    private clampDb(db: number, cap: number): number {
        const limited = Math.min(Math.max(db, MIN_DB), cap);
        let stepped = Math.round(limited * 2) / 2;
        if (stepped > cap) stepped = Math.floor(cap * 2) / 2;
        return stepped;
    }

    // Power-on is only "ready" once a fresh read shows power on (and volume, when supported).
    private async waitReady(session: Session, zone: Zone): Promise<Observed> {
        const deadline = Date.now() + this.readyMs;
        for (;;) {
            const state = await this.read(session, zone);
            const needsVolume = session.transport.capabilities(zone).volume;
            if (state.power === true && (!needsVolume || state.volumeDb !== undefined)) return state;
            if (Date.now() >= deadline) throw new Error(`${zone} not ready within ${this.readyMs}ms after power on`);
            await this.sleep(this.readyPollMs);
            this.live(session);
        }
    }

    private async applyStartupVolume(session: Session, zone: Zone, cfg: ZoneConfig, state: Observed): Promise<Observed> {
        if (!session.transport.capabilities(zone).volume) return state;
        const cap = this.capFor(zone);
        let target: number | undefined;
        if (typeof cfg.startupDb === "number" && Number.isFinite(cfg.startupDb)) {
            target = this.clampDb(cfg.startupDb, cap);
        } else if (state.volumeDb !== undefined && state.volumeDb > cap) {
            target = this.clampDb(cap, cap);
        }
        if (target === undefined || target === state.volumeDb) return state;
        try {
            await this.write(session, zone, makeChange("volumeDb", target));
            return { ...state, volumeDb: target };
        } catch (err) {
            if (!(err instanceof StaleSessionError) && (state.volumeDb === undefined || state.volumeDb > target)) {
                // Could not lower the volume: silence the zone rather than wake it loud.
                await this.write(session, zone, makeChange("muted", true)).catch(() => undefined);
            }
            throw err;
        }
    }

    // ---- Transport helpers ---------------------------------------------

    private live(session: Session): void {
        if (session.epoch !== this.epoch) throw new StaleSessionError();
    }

    private assertEpoch(epoch: number): void {
        if (epoch !== this.epoch) throw new StaleSessionError();
    }

    /** Fresh receiver read; returns exactly what the transport reported. */
    private async read(session: Session, zone: Zone): Promise<Observed> {
        this.live(session);
        try {
            const observed = await session.transport.read(zone);
            this.live(session);
            this.observe(zone, observed, true);
            return observed;
        } catch (err) {
            if (err instanceof StaleSessionError) throw err;
            this.live(session);
            // A failed read of a zone we do not expose is not evidence the link is down.
            if (this.snaps.has(zone)) this.connectionLost(session.epoch, err);
            throw err;
        }
    }

    /** Returns the receiver-confirmed state reported by the write (may be partial). */
    private async write(session: Session, zone: Zone, change: Change): Promise<Observed> {
        this.live(session); // cancel before touching the receiver
        try {
            const result = await session.transport.write(zone, change);
            this.live(session);
            this.observe(zone, result);
            return result;
        } catch (err) {
            if (err instanceof StaleSessionError) throw err;
            this.live(session);
            // State is uncertain after a failed write: re-observe, never retry.
            if (this.snaps.has(zone)) {
                try {
                    const observed = await session.transport.read(zone);
                    this.live(session);
                    this.observe(zone, observed, true);
                } catch (readErr) {
                    if (readErr instanceof StaleSessionError) throw readErr;
                    this.connectionLost(session.epoch, readErr);
                }
            }
            throw err;
        }
    }

    private async confirm(session: Session, zone: Zone, key: "muted" | ProfileKey, want: unknown, result: Observed): Promise<boolean> {
        if (result[key] === want) return true;
        return (await this.read(session, zone))[key] === want;
    }

    private sleep(ms: number): Promise<void> {
        return new Promise<void>((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this.sleepers.delete(done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            this.sleepers.add(done);
        });
    }

    private withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
            promise.then(
                (value) => {
                    clearTimeout(timer);
                    resolve(value);
                },
                (err) => {
                    clearTimeout(timer);
                    reject(err);
                },
            );
        });
    }

    // ---- Snapshot state --------------------------------------------------

    /**
     * `full` marks a complete transport.read (connect, poll, command read). Partial events and write
     * confirmations never invalidate anything. A full read that no longer reports a positive receiver
     * max must not leave stale extra headroom behind; a stricter (<= 0) limit is kept.
     */
    private observe(zone: Zone, observed: Observed, full = false): void {
        if (!this.snaps.has(zone)) return;
        this.mutate(zone, (s) => {
            const target = s as unknown as Record<string, unknown>;
            for (const key of OBSERVED_KEYS) {
                const value = observed[key];
                if (value !== undefined) target[key] = value;
            }
            if (full && observed.maxDb === undefined && typeof s.maxDb === "number" && s.maxDb > 0) delete s.maxDb;
            s.lastSeen = Date.now();
        });
        if (observed.power === false) {
            this.records.delete(zone);
            this.originallyOn.delete(zone);
        }
    }

    private refreshCapabilities(transport: Transport): void {
        for (const zone of this.snaps.keys()) {
            try {
                const caps = transport.capabilities(zone);
                this.mutate(zone, (s) => {
                    s.capabilities = { ...caps, ...(caps.inputs ? { inputs: [...caps.inputs] } : {}) };
                });
            } catch {
                // keep previous capabilities
            }
        }
    }

    private setWarning(zone: Zone, warning: string | undefined): void {
        this.mutate(zone, (s) => {
            if (warning === undefined) {
                delete s.warning;
                if (s.status === "degraded") s.status = "ready";
            } else {
                s.warning = warning;
                if (s.status === "ready") s.status = "degraded";
            }
        });
    }

    private mutate(zone: Zone, fn: (s: Snapshot) => void): void {
        const current = this.snaps.get(zone);
        if (!current) return;
        const next = cloneSnapshot(current);
        fn(next);
        const changed = signature(next) !== signature(current);
        this.snaps.set(zone, next);
        if (!changed) return;
        for (const listener of [...this.listeners]) {
            try {
                listener(zone, cloneSnapshot(next));
            } catch {
                // a faulty subscriber must not affect the controller
            }
        }
    }
}
