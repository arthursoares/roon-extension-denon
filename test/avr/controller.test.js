"use strict";
// Exercise the real helper; the spy only records calls (and lets one test force an invalid result).
jest.mock("../../dist/volume-limit", () => {
    const actual = jest.requireActual("../../dist/volume-limit");
    return { ...actual, volumeLimit: jest.fn(actual.volumeLimit) };
});
const { ReceiverController } = require("../../dist/controller");
const { volumeLimit } = require("../../dist/volume-limit");
const actualVolumeLimit = jest.requireActual("../../dist/volume-limit").volumeLimit;
const PROFILE_KEYS = ["multEQ", "dynamicEQ", "referenceLevel", "dynamicVolume"];

const flush = async (n = 10) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
const until = async (fn, ms = 1000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error("condition not met: " + fn);
};

class FakeTransport {
    constructor(init = {}) {
        this.zones = {
            main: { power: true, input: "CD", volumeDb: -40, maxDb: undefined, muted: false },
            zone2: { power: false, input: "TUNER", volumeDb: -50, muted: false },
        };
        for (const [z, s] of Object.entries(init)) Object.assign(this.zones[z], s);
        this.calls = [];
        this.writes = [];
        this.inFlight = 0;
        this.maxInFlight = 0;
        this.closed = 0;
        this.opts = { volume: true, audyssey: true };
        this.failWrite = {}; // key -> Error
        this.ignoreWrite = {}; // key -> true (write "succeeds" but state does not change)
        this.wakeReads = 0; // reads after power-on before volume becomes known
        this.readError = undefined;
        this.openError = undefined;
        this.latency = 0;
    }
    async track(fn) {
        this.inFlight++;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        try {
            if (this.latency) await new Promise((r) => setTimeout(r, this.latency));
            else await Promise.resolve();
            return fn();
        } finally {
            this.inFlight--;
        }
    }
    async open(update, lost) {
        this.update = update;
        this.lost = lost;
        this.calls.push("open");
        if (this.openError) throw this.openError;
    }
    capabilities() {
        return { ...this.opts, inputs: ["CD", "TUNER", "GAME"] };
    }
    read(zone) {
        return this.track(() => {
            this.calls.push(`read:${zone}`);
            if (this.readError) throw this.readError;
            const s = { ...this.zones[zone] };
            if (this.hideProfile) for (const k of PROFILE_KEYS) delete s[k];
            if (this.pendingWake && zone === this.pendingWake.zone) {
                if (this.pendingWake.reads-- > 0) delete s.volumeDb;
                else this.pendingWake = undefined;
            }
            return s;
        });
    }
    write(zone, change) {
        return this.track(() => {
            this.calls.push(`write:${zone}:${change.key}=${change.value}`);
            this.writes.push({ zone, ...change });
            if (this.hideProfile && PROFILE_KEYS.includes(change.key)) {
                if (!this.profileOpen) throw new Error("profile session closed");
                if (this.profileWriteError) throw this.profileWriteError;
                if (!this.ignoreWrite[change.key]) this.zones[zone][change.key] = change.value;
                return { [change.key]: this.zones[zone][change.key] };
            }
            const err = this.failWrite[change.key];
            if (err) {
                if (this.breakReadsOnFail) this.readError = new Error("link down");
                throw err;
            }
            if (!this.ignoreWrite[change.key]) this.zones[zone][change.key] = change.value;
            if (change.key === "input" && this.perInput && this.perInput[change.value]) {
                Object.assign(this.zones[zone], this.perInput[change.value]);
            }
            if (change.key === "power") {
                // Telnet-style: the power response carries only the power flag.
                if (change.value && this.wakeReads > 0) this.pendingWake = { zone, reads: this.wakeReads };
                return { power: change.value };
            }
            return { ...this.zones[zone] };
        });
    }
    close() {
        this.closed++;
    }
}

const zoneCfg = (extra = {}) => ({ zone: "main", name: "Main", ...extra });
const cfg = (zones = [zoneCfg()], extra = {}) => ({ id: "avr", host: "1.2.3.4", transport: "telnet", zones, ...extra });

let decorate;
async function boot(config, init, options = {}) {
    const transports = [];
    const factory = () => {
        const t = new FakeTransport(init);
        // later transports share the previous physical state
        if (transports.length) t.zones = JSON.parse(JSON.stringify(transports[transports.length - 1].zones));
        if (decorate) decorate(t);
        transports.push(t);
        return t;
    };
    const c = new ReceiverController(config, factory, { pollMs: 20, retryMs: 10, readyMs: 400, ...options });
    c.start();
    await until(() => c.snapshot(config.zones[0].zone).status === "ready");
    return { c, transports, t: transports[0] };
}

// HTTP-style transport: ordinary reads never show profile values; only a short-lived profile session does.
function withProfileSession(t) {
    t.hideProfile = true;
    t.opts.audyssey = false;
    const defaults = { multEQ: "OFF", dynamicEQ: false, referenceLevel: 0, dynamicVolume: "OFF" };
    for (const [k, v] of Object.entries(defaults)) if (t.zones.main[k] === undefined) t.zones.main[k] = v;
    t.profileOpen = false;
    t.begins = [];
    t.ends = 0;
    t.beginProfile = async (input) => {
        t.calls.push(`beginProfile:${input}`);
        t.begins.push(input);
        if (t.beginGate) await t.beginGate;
        if (t.beginError) throw t.beginError;
        t.profileOpen = true;
        const out = { input: t.zones.main.input, power: t.zones.main.power };
        for (const k of PROFILE_KEYS) if (t.zones.main[k] !== undefined) out[k] = t.zones.main[k];
        if (t.beginInputOverride) out.input = t.beginInputOverride;
        if (t.beginPowerOverride !== undefined) out.power = t.beginPowerOverride;
        for (const k of t.hideReadback || []) delete out[k];
        return out;
    };
    t.endProfile = () => {
        t.calls.push("endProfile");
        t.ends++;
        t.profileOpen = false;
    };
    return t;
}

let live = [];
afterEach(() => {
    decorate = undefined;
    volumeLimit.mockImplementation(actualVolumeLimit);
    live.forEach((c) => c.stop());
    live = [];
});
const make = async (...args) => {
    const r = await boot(...args);
    live.push(r.c);
    return r;
};

describe("connection and snapshots", () => {
    test("opens, reads all zones, becomes ready and notifies subscribers", async () => {
        const config = cfg([zoneCfg(), zoneCfg({ zone: "zone2", name: "Z2" })]);
        const events = [];
        const transports = [];
        const c = new ReceiverController(config, () => (transports[0] = new FakeTransport()), { pollMs: 1000 });
        live.push(c);
        c.subscribe((z, s) => events.push([z, s.status]));
        expect(c.snapshot("main").status).toBe("offline");
        c.start();
        await until(() => c.snapshot("zone2").status === "ready");
        expect(c.snapshot("main")).toMatchObject({ status: "ready", power: true, input: "CD", volumeDb: -40 });
        expect(c.snapshot("zone2")).toMatchObject({ power: false, capabilities: { volume: true, audyssey: true } });
        expect(events).toContainEqual(["main", "connecting"]);
        expect(events).toContainEqual(["main", "ready"]);
    });

    test("snapshots are copies and unsubscribe works", async () => {
        const { c } = await make(cfg());
        const snap = c.snapshot("main");
        snap.volumeDb = 99;
        expect(c.snapshot("main").volumeDb).toBe(-40);
        const seen = [];
        const off = c.subscribe((z, s) => seen.push(s));
        off();
        await c.volume("main", "absolute", -30);
        expect(seen).toHaveLength(0);
    });

    test("unsolicited transport updates reach the snapshot; polls pick up manual changes", async () => {
        const { c, t } = await make(cfg());
        const seen = [];
        c.subscribe((_z, s) => seen.push(s.volumeDb));
        t.update("main", { volumeDb: -33 });
        expect(c.snapshot("main").volumeDb).toBe(-33);
        t.zones.main.volumeDb = -22; // remote control, only visible by polling
        await until(() => c.snapshot("main").volumeDb === -22);
        expect(seen).toEqual([-33, -22]);
    });

    test("open failure retries with backoff and eventually connects; no writes happen", async () => {
        const made = [];
        const factory = () => {
            const t = new FakeTransport();
            if (made.length < 2) t.openError = new Error("refused");
            made.push(t);
            return t;
        };
        const c = new ReceiverController(cfg(), factory, { pollMs: 1000, retryMs: 10 });
        live.push(c);
        c.start();
        await until(() => c.snapshot("main").status === "ready");
        expect(made).toHaveLength(3);
        expect(made[0].closed).toBe(1);
        expect(made.flatMap((t) => t.writes)).toEqual([]);
    });

    test("connection loss: offline, queued work rejected, read-only reconnect, no replay", async () => {
        const { c, t, transports } = await make(cfg(), {}, { retryMs: 150 });
        t.latency = 15;
        const first = c.volume("main", "absolute", -30);
        const queued = c.mute("main", "on");
        await flush(2);
        t.lost();
        await expect(queued).rejects.toThrow(/connection lost/);
        await first.catch(() => undefined);
        expect(c.snapshot("main").status).toBe("offline");
        await expect(c.volume("main", "absolute", -20)).rejects.toThrow(/not connected/);
        expect(t.closed).toBe(1);
        await until(() => transports.length === 2 && c.snapshot("main").status === "ready");
        expect(transports[1].writes).toEqual([]);
        expect(transports[0].writes.some((w) => w.key === "muted")).toBe(false);
        // stale callbacks from the old session are ignored
        t.update("main", { volumeDb: -1 });
        expect(c.snapshot("main").volumeDb).not.toBe(-1);
        t.lost();
        expect(c.snapshot("main").status).toBe("ready");
    });

    test("failed poll read triggers reconnect", async () => {
        const { c, t, transports } = await make(cfg());
        t.readError = new Error("timeout");
        await until(() => transports.length === 2);
        await until(() => c.snapshot("main").status === "ready");
    });

    test("stop closes transport, goes offline, and cancels reconnects", async () => {
        const { c, t, transports } = await make(cfg());
        c.stop();
        expect(t.closed).toBe(1);
        expect(c.snapshot("main").status).toBe("offline");
        await expect(c.mute("main", "on")).rejects.toThrow(/not connected/);
        await flush(5);
        await new Promise((r) => setTimeout(r, 60));
        expect(transports).toHaveLength(1);
        c.start(); // restartable
        await until(() => c.snapshot("main").status === "ready");
        expect(transports).toHaveLength(2);
    });
});

describe("serialized queue and volume", () => {
    test("all transport calls are strictly serialized, including polls", async () => {
        const { c, t } = await make(cfg([zoneCfg(), zoneCfg({ zone: "zone2" })]));
        t.latency = 3;
        await Promise.all([
            c.volume("main", "absolute", -30),
            c.mute("main", "on"),
            c.volume("zone2", "absolute", -45).catch(() => undefined),
            c.mute("main", "off"),
        ]);
        await new Promise((r) => setTimeout(r, 60));
        expect(t.maxInFlight).toBe(1);
    });

    test("a synchronous burst of relative steps is combined into one write", async () => {
        const { c, t } = await make(cfg());
        await Promise.all([1, 2, 3, -1].map((d) => c.volume("main", "relative", d)));
        const vols = t.writes.filter((w) => w.key === "volumeDb");
        expect(vols).toEqual([{ zone: "main", key: "volumeDb", value: -35 }]);
    });

    test("absolute resets earlier ops; later relatives apply on top; order preserved around other commands", async () => {
        const { c, t } = await make(cfg());
        await Promise.all([
            c.volume("main", "relative", 5),
            c.volume("main", "absolute", -30),
            c.volume("main", "relative", -2),
            c.mute("main", "on"),
            c.volume("main", "absolute", -20),
        ]);
        expect(t.writes.map((w) => `${w.key}=${w.value}`)).toEqual(["volumeDb=-32", "muted=true", "volumeDb=-20"]);
    });

    test("combining respects the max at every step (clamp then step down)", async () => {
        const { c, t } = await make(cfg([zoneCfg({ maxDb: -38 })]));
        await Promise.all([c.volume("main", "relative", 10), c.volume("main", "relative", -3)]);
        // -40 +10 -> clamped -38, then -3 -> -41 (not -33)
        expect(t.writes.at(-1)).toMatchObject({ key: "volumeDb", value: -41 });
    });

    test("cap is min(receiver max, user max) with default 0 dB", async () => {
        const a = await make(cfg([zoneCfg()]));
        await a.c.volume("main", "absolute", 10);
        expect(a.t.writes.at(-1).value).toBe(0);

        const b = await make(cfg([zoneCfg({ maxDb: -20 })]), { main: { maxDb: -10 } });
        await b.c.volume("main", "absolute", -5);
        expect(b.t.writes.at(-1).value).toBe(-20);

        const d = await make(cfg([zoneCfg({ maxDb: -10 })]), { main: { maxDb: -25 } });
        await d.c.volume("main", "absolute", -5);
        expect(d.t.writes.at(-1).value).toBe(-25);
    });

    test("rounds to receiver 0.5 dB steps without exceeding the cap and floors at -80", async () => {
        const { c, t } = await make(cfg([zoneCfg({ maxDb: -30.2 })]));
        await c.volume("main", "absolute", -30.3);
        expect(t.writes.at(-1).value).toBeLessThanOrEqual(-30.2);
        expect(t.writes.at(-1).value * 2).toBe(Math.round(t.writes.at(-1).value * 2));
        await c.volume("main", "absolute", -500);
        expect(t.writes.at(-1).value).toBe(-80);
    });

    test("rejects invalid input, standby zones, and unknown relative base without writing", async () => {
        const { c, t } = await make(cfg([zoneCfg(), zoneCfg({ zone: "zone2" })]));
        await expect(c.volume("main", "absolute", NaN)).rejects.toThrow();
        await expect(c.volume("zone2", "absolute", -40)).rejects.toThrow(/standby/);
        await expect(c.volume("nope", "absolute", -40)).rejects.toThrow(/unknown zone/);
        t.zones.main.volumeDb = undefined;
        await expect(c.volume("main", "relative", 1)).rejects.toThrow(/unknown/);
        expect(t.writes).toEqual([]);
    });

    test("queue is bounded", async () => {
        const { c, t } = await make(cfg(), {}, { maxQueue: 2, pollMs: 100000 });
        t.latency = 10;
        const results = await Promise.allSettled([
            c.mute("main", "on"),
            c.mute("main", "off"),
            c.mute("main", "on"),
            c.mute("main", "off"),
        ]);
        expect(results.filter((r) => r.status === "rejected").map((r) => r.reason.name)).toContain("QueueFullError");
        expect(results[0].status).toBe("fulfilled");
    });

    test("failed write is not retried and state is re-read", async () => {
        const { c, t } = await make(cfg());
        t.failWrite.volumeDb = new Error("timeout");
        await expect(c.volume("main", "absolute", -30)).rejects.toThrow("timeout");
        expect(t.writes.filter((w) => w.key === "volumeDb")).toHaveLength(1);
        expect(t.calls.at(-1)).toBe("read:main");
        expect(c.snapshot("main").status).toBe("ready");
    });
});

describe("mute", () => {
    test("explicit on/off and toggle resolve to explicit values", async () => {
        const { c, t } = await make(cfg());
        await c.mute("main", "on");
        expect(c.snapshot("main").muted).toBe(true);
        await c.mute("main", "toggle");
        expect(t.writes.at(-1)).toMatchObject({ key: "muted", value: false });
        await c.mute("main", "toggle");
        expect(t.writes.at(-1)).toMatchObject({ key: "muted", value: true });
        await c.mute("main", "off");
        expect(c.snapshot("main").muted).toBe(false);
    });

    test("never unmutes blind when the volume is unknown", async () => {
        const { c, t } = await make(cfg(), { main: { muted: true } });
        t.zones.main.volumeDb = undefined;
        await expect(c.mute("main", "off")).rejects.toThrow(/volume unknown/);
        await expect(c.mute("main", "toggle")).rejects.toThrow(/volume unknown/);
        expect(t.writes).toEqual([]);
        await c.mute("main", "on"); // muting is always allowed
    });

    test("toggle with unknown state refuses; unconfirmed write rejects", async () => {
        const { c, t } = await make(cfg());
        t.zones.main.muted = undefined;
        await expect(c.mute("main", "toggle")).rejects.toThrow(/unknown/);
        expect(t.writes).toEqual([]);
        t.ignoreWrite.muted = true;
        await expect(c.mute("main", "on")).rejects.toThrow(/not confirmed/);
    });

    test("unmuting never lands above the safe cap", async () => {
        const { c, t } = await make(cfg([zoneCfg({ maxDb: -30 })]), { main: { muted: true, volumeDb: -10 } });
        await c.mute("main", "off");
        expect(t.writes.map((w) => `${w.key}=${w.value}`)).toEqual(["volumeDb=-30", "muted=false"]);
    });
});

describe("activate", () => {
    const standbyInit = { main: { power: false, volumeDb: -5 } };

    test("waits for readiness through observed reads (no fixed sleep), sets safe startup volume, then input", async () => {
        const config = cfg([zoneCfg({ input: "GAME", startupDb: -45 })]);
        const { c, t } = await make(config, standbyInit, { pollMs: 100000 });
        t.wakeReads = 3;
        const start = Date.now();
        await c.activate("main");
        const log = t.calls.filter((x) => x !== "open");
        const iPower = log.indexOf("write:main:power=true");
        const iVol = log.indexOf("write:main:volumeDb=-45");
        const iInput = log.indexOf("write:main:input=GAME");
        expect(iPower).toBeGreaterThan(-1);
        expect(log.slice(iPower + 1, iVol).filter((x) => x === "read:main").length).toBeGreaterThanOrEqual(3);
        expect(iVol).toBeLessThan(iInput);
        expect(Date.now() - start).toBeLessThan(380);
        expect(c.snapshot("main")).toMatchObject({ power: true, volumeDb: -45, input: "GAME" });
    });

    test("power-write response alone is not readiness: a fresh read is required before volume/input", async () => {
        const { c, t } = await make(cfg([zoneCfg({ input: "GAME", startupDb: -45 })]), standbyInit, { pollMs: 100000 });
        await c.activate("main");
        const log = t.calls.filter((x) => x !== "open");
        const iPower = log.indexOf("write:main:power=true");
        expect(log[iPower + 1]).toBe("read:main");
        expect(log.indexOf("write:main:volumeDb=-45")).toBeGreaterThan(iPower + 1);
        // fresh read (not the stale -5 snapshot) gates readiness: no extra wait reads once it is ready
        expect(log.slice(iPower + 1, log.indexOf("write:main:volumeDb=-45"))).toEqual(["read:main"]);
    });

    test("times out when the zone never becomes ready", async () => {
        const { c, t } = await make(cfg(), standbyInit, { readyMs: 60, pollMs: 100000 });
        t.wakeReads = 1e9;
        await expect(c.activate("main")).rejects.toThrow(/not ready/);
        expect(t.writes.filter((w) => w.key !== "power")).toEqual([]);
    });

    test("never wakes louder than the cap even without startupDb", async () => {
        const { c, t } = await make(cfg([zoneCfg({ maxDb: -30 })]), standbyInit);
        await c.activate("main");
        expect(t.writes.map((w) => `${w.key}=${w.value}`)).toEqual(["power=true", "volumeDb=-30"]);
    });

    test("failed startup volume mutes the zone and rejects", async () => {
        const { c, t } = await make(cfg([zoneCfg({ startupDb: -45 })]), standbyInit);
        t.failWrite.volumeDb = new Error("nope");
        await expect(c.activate("main")).rejects.toThrow("nope");
        expect(t.zones.main.muted).toBe(true);
    });

    test("already-on zone: no power write, no startup volume, input only when different", async () => {
        const { c, t } = await make(cfg([zoneCfg({ input: "CD", startupDb: -60 })]));
        await c.activate("main");
        expect(t.writes).toEqual([]);
    });

    test("input is verified; mismatch rejects and the profile is skipped", async () => {
        const config = cfg([zoneCfg({ input: "GAME", profile: { dynamicEQ: true } })]);
        const { c, t } = await make(config);
        t.ignoreWrite.input = true;
        await expect(c.activate("main")).rejects.toThrow(/not confirmed/);
        expect(t.writes.map((w) => w.key)).toEqual(["input"]);
    });

    test("input change refreshes per-input Audyssey values before comparing the profile", async () => {
        const { c, t } = await make(cfg([zoneCfg({ input: "GAME", profile: { dynamicEQ: true } })]), { main: { dynamicEQ: true } });
        t.perInput = { GAME: { dynamicEQ: false } }; // GAME remembers its own setting
        await c.activate("main");
        expect(t.writes.map((w) => `${w.key}=${w.value}`)).toEqual(["input=GAME", "dynamicEQ=true"]);
        expect(t.zones.main.dynamicEQ).toBe(true);
    });

    test("no transport write is issued after the session ends (even when recovery read fails)", async () => {
        const profile = { multEQ: "FLAT", dynamicEQ: true };
        const { c, t } = await make(cfg([zoneCfg({ profile })]));
        t.failWrite.multEQ = new Error("write failed");
        t.breakReadsOnFail = true;
        await expect(c.activate("main")).rejects.toThrow();
        await flush(5);
        expect(t.writes.map((w) => w.key)).toEqual(["multEQ"]);
        expect(t.closed).toBe(1);
    });

    test("profile errors are isolated per key and surface as a degraded warning", async () => {
        const profile = { multEQ: "FLAT", dynamicEQ: true, referenceLevel: 5, dynamicVolume: "MED" };
        const { c, t } = await make(cfg([zoneCfg({ input: "GAME", profile })]));
        t.failWrite.dynamicEQ = new Error("bad dynEQ");
        t.ignoreWrite.referenceLevel = true;
        await c.activate("main");
        const keys = t.writes.map((w) => w.key);
        expect(keys).toEqual(["input", "multEQ", "dynamicEQ", "referenceLevel", "dynamicVolume"]);
        const snap = c.snapshot("main");
        expect(snap.status).toBe("degraded");
        expect(snap.warning).toMatch(/dynamicEQ: bad dynEQ/);
        expect(snap.warning).toMatch(/referenceLevel/);
        expect(snap).toMatchObject({ multEQ: "FLAT", dynamicVolume: "MED" });
        // a clean re-activation clears the warning
        delete t.failWrite.dynamicEQ;
        delete t.ignoreWrite.referenceLevel;
        await c.activate("main");
        expect(c.snapshot("main")).toMatchObject({ status: "ready" });
        expect(c.snapshot("main").warning).toBeUndefined();
    });

    test("profile skipped with a warning when Audyssey is unavailable", async () => {
        const { c, t } = await make(cfg([zoneCfg({ profile: { dynamicEQ: true } })]));
        t.opts.audyssey = false;
        await c.activate("main");
        expect(t.writes).toEqual([]);
        expect(c.snapshot("main").warning).toMatch(/Audyssey/);
    });

    test("activation is not replayed on reconnect", async () => {
        const { c, t, transports } = await make(cfg([zoneCfg({ input: "GAME" })]));
        await c.activate("main");
        t.lost();
        await until(() => transports.length === 2 && c.snapshot("main").status === "ready");
        expect(transports[1].writes).toEqual([]);
    });

    test("session ending mid-activation cancels the remaining steps", async () => {
        const { c, t, transports } = await make(cfg([zoneCfg({ input: "GAME", profile: { dynamicEQ: true } })]), {
            main: { power: false, volumeDb: -40 },
        });
        t.wakeReads = 1e9;
        const p = c.activate("main");
        const settled = p.then(() => "ok", (e) => e.message);
        await until(() => t.calls.filter((x) => x === "read:main").length > 3);
        t.lost();
        await expect(settled).resolves.toMatch(/session ended|lost/);
        await until(() => transports.length === 2);
        expect(t.writes.map((w) => w.key)).toEqual(["power"]);
    });
});

describe("standby and restore", () => {
    const two = (z1 = {}, z2 = {}) => cfg([zoneCfg(z1), zoneCfg({ zone: "zone2", name: "Z2", ...z2 })]);

    test("standby is zone local by default", async () => {
        const { c, t } = await make(two(), { zone2: { power: true } });
        await c.standby("zone2");
        expect(t.writes).toEqual([{ zone: "zone2", key: "power", value: false }]);
        expect(t.zones.main.power).toBe(true);
    });

    test("powerOffBoth targets both physical zones even when only one is exposed; false stays local", async () => {
        const { c, t } = await make(cfg([zoneCfg({ powerOffBoth: true })]), { zone2: { power: true } });
        await c.standby("main");
        expect(t.writes.map((w) => `${w.zone}:${w.key}=${w.value}`)).toEqual(["zone2:power=false", "main:power=false"]);
        const local = await make(cfg([zoneCfg()]), { zone2: { power: true } });
        await local.c.standby("main");
        expect(local.t.writes.map((w) => w.zone)).toEqual(["main"]);
    });

    test("unexposed-zone failure under powerOffBoth does not fail standby or drop the link", async () => {
        const { c, t } = await make(cfg([zoneCfg({ powerOffBoth: true })]), { zone2: { power: true } });
        const orig = t.write.bind(t);
        t.write = (zone, ch) => (zone === "zone2" ? Promise.reject(new Error("no zone2")) : orig(zone, ch));
        await c.standby("main");
        expect(t.zones.main.power).toBe(false);
        expect(c.snapshot("main").status).not.toBe("offline");
    });

    test("powerOffBoth turns off every zone, main last; skips zones already off", async () => {
        const { c, t } = await make(two({ powerOffBoth: true }), { zone2: { power: true } });
        await c.standby("main");
        expect(t.writes.map((w) => `${w.zone}:${w.key}=${w.value}`)).toEqual(["zone2:power=false", "main:power=false"]);
        await c.standby("main");
        expect(t.writes).toHaveLength(2);
    });

    test("powerOffBoth keeps going after a failure and reports it", async () => {
        const { c, t } = await make(two({ powerOffBoth: true }), { zone2: { power: true } });
        const orig = t.write.bind(t);
        t.write = (zone, ch) => (zone === "zone2" ? Promise.reject(new Error("z2 fail")) : orig(zone, ch));
        await expect(c.standby("main")).rejects.toThrow("z2 fail");
        expect(t.zones.main.power).toBe(false);
    });

    test("restore: originally-on zone returns to previous input/profile and stays on", async () => {
        const config = cfg([zoneCfg({ input: "GAME", restore: true, profile: { dynamicEQ: true, multEQ: "FLAT" } })]);
        const { c, t } = await make(config, { main: { input: "CD", dynamicEQ: false, multEQ: "AUDYSSEY" } });
        await c.activate("main");
        expect(c.snapshot("main")).toMatchObject({ input: "GAME", dynamicEQ: true, multEQ: "FLAT" });
        t.writes.length = 0;
        await c.standby("main");
        expect(t.writes.map((w) => `${w.key}=${w.value}`)).toEqual(["multEQ=AUDYSSEY", "dynamicEQ=false", "input=CD"]);
        expect(t.zones.main.power).toBe(true);
        // session is consumed: next standby powers off
        await c.standby("main");
        expect(t.zones.main.power).toBe(false);
    });

    test("restore keeps the first previous state across repeated activations", async () => {
        const { c, t } = await make(cfg([zoneCfg({ input: "GAME", restore: true })]));
        await c.activate("main");
        t.zones.main.input = "CD"; // not manual: pretend nothing, re-activate
        await c.activate("main");
        await c.standby("main");
        expect(t.zones.main.input).toBe("CD");
    });

    test("manual change after activation: no restore and no power-off of someone else's session", async () => {
        const config = cfg([zoneCfg({ input: "GAME", restore: true, profile: { dynamicEQ: true } })]);
        for (const manual of [{ input: "TUNER" }, { dynamicEQ: false }]) {
            const { c, t } = await make(config, { main: { dynamicEQ: false } });
            await c.activate("main");
            Object.assign(t.zones.main, manual); // someone used the remote
            t.writes.length = 0;
            await c.standby("main");
            expect(t.writes).toEqual([]);
            expect(t.zones.main.power).toBe(true);
            expect(t.zones.main).toMatchObject(manual);
        }
    });

    test("restore is never done after reconnect, and the originally-on device is still not powered off", async () => {
        const config = cfg([zoneCfg({ input: "GAME", restore: true })]);
        const { c, t, transports } = await make(config);
        await c.activate("main");
        t.lost();
        await until(() => transports.length === 2 && c.snapshot("main").status === "ready");
        await c.standby("main");
        expect(transports[1].writes).toEqual([]);
        expect(transports[1].zones.main).toMatchObject({ input: "GAME", power: true });
    });

    test("originally-off zone is powered off on standby even with restore enabled", async () => {
        const { c, t } = await make(cfg([zoneCfg({ input: "GAME", restore: true })]), { main: { power: false, volumeDb: -50 } });
        await c.activate("main");
        t.writes.length = 0;
        await c.standby("main");
        expect(t.writes).toEqual([{ zone: "main", key: "power", value: false }]);
    });

    test("receiver turned off elsewhere drops the restore record", async () => {
        const { c, t } = await make(cfg([zoneCfg({ input: "GAME", restore: true })]));
        await c.activate("main");
        t.update("main", { power: false });
        t.zones.main.power = true; // it came back on by itself
        t.writes.length = 0;
        await c.standby("main");
        expect(t.writes).toEqual([{ zone: "main", key: "power", value: false }]);
    });

    test("restore without the flag does nothing special", async () => {
        const { c, t } = await make(cfg([zoneCfg({ input: "GAME" })]));
        await c.activate("main");
        t.writes.length = 0;
        await c.standby("main");
        expect(t.writes).toEqual([{ zone: "main", key: "power", value: false }]);
    });
});

describe("unconfirmed power (partial reads) and restore guards", () => {
    // Snapshot still says power:true from boot; the fresh read omits power entirely.
    const noPower = (t, zone = "main") => {
        t.zones[zone].power = undefined;
    };

    test("volume, unmute, activate and standby refuse when a fresh read has no power, before any write", async () => {
        const config = cfg([zoneCfg({ input: "GAME", profile: { dynamicEQ: true } })]);
        const { c, t } = await make(config, { main: { muted: true } });
        expect(c.snapshot("main").power).toBe(true);
        noPower(t);
        await expect(c.volume("main", "absolute", -30)).rejects.toThrow(/power state unknown/);
        await expect(c.mute("main", "off")).rejects.toThrow(/power state unknown/);
        await expect(c.mute("main", "toggle")).rejects.toThrow(/power state unknown/);
        await expect(c.activate("main")).rejects.toThrow(/power state unknown/);
        await expect(c.standby("main")).rejects.toThrow(/power state unknown/);
        expect(t.writes).toEqual([]);
        expect(c.snapshot("main").status).toBe("ready");
        await c.mute("main", "on"); // muting stays allowed
    });

    test("standby of a restore-enabled zone with unknown power neither restores nor powers off", async () => {
        const { c, t } = await make(cfg([zoneCfg({ input: "GAME", restore: true })]));
        await c.activate("main");
        t.writes.length = 0;
        noPower(t);
        await expect(c.standby("main")).rejects.toThrow(/power state unknown/);
        expect(t.writes).toEqual([]);
    });

    test("powerOffBoth preflights both physical zones (even unregistered) and refuses unknown power before any write", async () => {
        const { c, t } = await make(cfg([zoneCfg({ powerOffBoth: true })]), { zone2: { power: true } });
        noPower(t, "zone2");
        t.calls.length = 0;
        await expect(c.standby("main")).rejects.toThrow(/zone2 power state unknown/);
        expect(t.writes).toEqual([]);
        expect(t.calls).toContain("read:zone2");
        expect(t.zones.main.power).toBe(true);
        // and the other direction: main unknown, zone2 on
        t.zones.zone2.power = true;
        noPower(t, "main");
        await expect(c.standby("main")).rejects.toThrow(/main power state unknown/);
        expect(t.writes).toEqual([]);
    });

    test("powerOffBoth reads every target before the first write and only powers OFF zones that are on", async () => {
        const { c, t } = await make(cfg([zoneCfg({ powerOffBoth: true })]), { zone2: { power: false } });
        t.calls.length = 0;
        await c.standby("main");
        expect(t.calls.indexOf("read:zone2")).toBeGreaterThan(-1);
        expect(t.calls.indexOf("read:zone2")).toBeLessThan(t.calls.findIndex((x) => x.startsWith("write:")));
        expect(t.writes).toEqual([{ zone: "main", key: "power", value: false }]);
        expect(t.writes.some((w) => w.value === true)).toBe(false);
        // main already off, zone2 on: only zone2 is written
        t.zones.zone2.power = true;
        t.writes.length = 0;
        await c.standby("main");
        expect(t.writes).toEqual([{ zone: "zone2", key: "power", value: false }]);
    });

    test("a failed read of an unregistered zone refuses standby without dropping the link", async () => {
        const { c, t } = await make(cfg([zoneCfg({ powerOffBoth: true })]));
        const orig = t.read.bind(t);
        t.read = (zone) => (zone === "zone2" ? Promise.reject(new Error("no zone2")) : orig(zone));
        await expect(c.standby("main")).rejects.toThrow("no zone2");
        expect(t.writes).toEqual([]);
        expect(c.snapshot("main").status).toBe("ready");
    });

    test("profile-only activation of an already-on zone remembers the actual input and restores the profile", async () => {
        const { c, t } = await make(cfg([zoneCfg({ restore: true, profile: { dynamicEQ: true } })]), { main: { dynamicEQ: false } });
        await c.activate("main");
        t.writes.length = 0;
        await c.standby("main");
        expect(t.writes).toEqual([{ zone: "main", key: "dynamicEQ", value: false }]);
        expect(t.zones.main).toMatchObject({ power: true, input: "CD" });
    });

    test("profile-only: a manual input switch blocks the restore (no writes, no power-off, other input's profile untouched)", async () => {
        const { c, t } = await make(cfg([zoneCfg({ restore: true, profile: { dynamicEQ: true } })]), { main: { dynamicEQ: false } });
        await c.activate("main");
        t.zones.main.input = "TUNER"; // dynamicEQ still reads true there (shared value), looks "untouched"
        t.writes.length = 0;
        await c.standby("main");
        expect(t.writes).toEqual([]);
        expect(t.zones.main).toMatchObject({ power: true, input: "TUNER", dynamicEQ: true });
    });

    test("never restores when the input is missing in the fresh read or was unknown at activation", async () => {
        // missing now
        const a = await make(cfg([zoneCfg({ restore: true, profile: { dynamicEQ: true } })]), { main: { dynamicEQ: false } });
        await a.c.activate("main");
        a.t.zones.main.input = undefined;
        a.t.writes.length = 0;
        await a.c.standby("main");
        expect(a.t.writes).toEqual([]);

        // unknown at activation
        const b = await make(cfg([zoneCfg({ restore: true, profile: { dynamicEQ: true } })]), { main: { dynamicEQ: false, input: undefined } });
        await b.c.activate("main");
        expect(b.t.zones.main.dynamicEQ).toBe(true);
        b.t.writes.length = 0;
        b.t.zones.main.input = "CD"; // appears later: still not trustworthy
        await b.c.standby("main");
        expect(b.t.writes).toEqual([]);
        expect(b.t.zones.main.power).toBe(true);
    });

    test("input switched by us is restored last and only while still on the activated input", async () => {
        const config = cfg([zoneCfg({ input: "GAME", restore: true, profile: { dynamicEQ: true } })]);
        const { c, t } = await make(config, { main: { dynamicEQ: false } });
        await c.activate("main");
        t.writes.length = 0;
        await c.standby("main");
        expect(t.writes.map((w) => `${w.key}=${w.value}`)).toEqual(["dynamicEQ=false", "input=CD"]);
    });
});

describe("optional profile session (HTTP mode)", () => {
    const profile = { dynamicEQ: true, multEQ: "FLAT" };
    const boot2 = async (zone, init = {}, options = {}) => {
        decorate = withProfileSession;
        return make(cfg([zoneCfg(zone)], { audyssey: true }), init, { pollMs: 15, ...options });
    };

    test("opens once, after confirmed power and input, with the known source; applies and tracks profile; ends", async () => {
        const { c, t } = await boot2({ input: "GAME", profile }, { main: { power: false, volumeDb: -50, dynamicEQ: false, multEQ: "OFF" } });
        await c.activate("main");
        expect(t.begins).toEqual(["GAME"]);
        expect(t.ends).toBe(1);
        const log = t.calls;
        expect(log.indexOf("beginProfile:GAME")).toBeGreaterThan(log.indexOf("write:main:input=GAME"));
        expect(log.indexOf("beginProfile:GAME")).toBeGreaterThan(log.indexOf("write:main:power=true"));
        expect(log.slice(log.indexOf("beginProfile:GAME"), log.indexOf("endProfile") + 1)).toEqual([
            "beginProfile:GAME",
            "write:main:multEQ=FLAT",
            "write:main:dynamicEQ=true",
            "endProfile",
        ]);
        expect(t.zones.main).toMatchObject({ dynamicEQ: true, multEQ: "FLAT" });
        expect(c.snapshot("main").warning).toBeUndefined();
        expect(c.snapshot("main").status).toBe("ready");
    });

    test("not opened on connect, by polling, or when the profile is already correct", async () => {
        const { c, t, transports } = await boot2({ input: "CD", profile }, { main: { dynamicEQ: true, multEQ: "FLAT" } });
        await new Promise((r) => setTimeout(r, 80)); // several polls
        t.lost();
        await until(() => transports.length === 2 && c.snapshot("main").status === "ready");
        const t2 = transports[1];
        await new Promise((r) => setTimeout(r, 40));
        expect(t2.begins).toEqual([]);
        await c.activate("main");
        expect(t2.begins).toEqual(["CD"]); // opened to compare, nothing to write
        expect(t2.writes).toEqual([]);
        expect(t2.ends).toBe(1);
    });

    test("unknown source: no session, optional warning, activation still succeeds", async () => {
        const { c, t } = await boot2({ profile }, { main: { input: undefined } });
        await c.activate("main");
        expect(t.begins).toEqual([]);
        expect(c.snapshot("main")).toMatchObject({ status: "degraded" });
        expect(c.snapshot("main").warning).toMatch(/source unknown/);
    });

    test("begin failure is an optional warning: ended, no reconnect, no recovery read", async () => {
        const { c, t, transports } = await boot2({ input: "GAME", profile });
        t.beginError = new Error("http 500");
        t.calls.length = 0;
        await expect(c.activate("main")).resolves.toBeUndefined();
        expect(t.ends).toBe(1);
        expect(c.snapshot("main").warning).toMatch(/profile session unavailable: http 500/);
        expect(t.calls.at(-2)).toBe("beginProfile:GAME");
        expect(transports).toHaveLength(1);
        expect(t.writes.map((w) => w.key)).toEqual(["input"]);
    });

    test("ambiguous profile write: warning, stops, ends, no recovery read, no retry, no reconnect", async () => {
        const { c, t, transports } = await boot2({ input: "GAME", profile });
        t.profileWriteError = new Error("timeout");
        t.calls.length = 0;
        await c.activate("main");
        const profileWrites = t.calls.filter((x) => /write:main:(multEQ|dynamicEQ)/.test(x));
        expect(profileWrites).toEqual(["write:main:multEQ=FLAT"]);
        expect(t.calls.slice(t.calls.indexOf("write:main:multEQ=FLAT"))).toEqual(["write:main:multEQ=FLAT", "endProfile"]);
        expect(t.ends).toBe(1);
        expect(c.snapshot("main").warning).toMatch(/multEQ: timeout/);
        expect(transports).toHaveLength(1);
    });

    test("unconfirmed profile write is a warning but later keys still apply", async () => {
        const { c, t } = await boot2({ input: "GAME", profile });
        t.ignoreWrite.multEQ = true;
        await c.activate("main");
        expect(c.snapshot("main").warning).toMatch(/multEQ: not confirmed/);
        expect(t.zones.main.dynamicEQ).toBe(true);
        expect(t.ends).toBe(1);
    });

    test("receiver source differing from the known source skips the profile and ends the session", async () => {
        const { c, t } = await boot2({ input: "GAME", profile });
        t.beginInputOverride = "TUNER";
        await c.activate("main");
        expect(t.writes.map((w) => w.key)).toEqual(["input"]);
        expect(c.snapshot("main").warning).toMatch(/did not confirm source GAME/);
        expect(t.ends).toBe(1);
    });

    test("stale session: cancelled while opening writes nothing and still ends the session", async () => {
        const { c, t } = await boot2({ input: "GAME", profile });
        let release;
        t.beginGate = new Promise((r) => (release = r));
        const p = c.activate("main").then(() => "ok", (e) => e.name);
        await until(() => t.begins.length === 1);
        t.lost();
        release();
        await expect(p).resolves.toBe("StaleSessionError");
        expect(t.ends).toBe(1);
        expect(t.writes.map((w) => w.key)).toEqual(["input"]);
    });

    test("stale session between profile writes stops further writes and ends", async () => {
        const { c, t } = await boot2({ input: "GAME", profile });
        const orig = t.write.bind(t);
        t.write = async (zone, ch) => {
            const r = await orig(zone, ch);
            if (ch.key === "multEQ") t.lost();
            return r;
        };
        const result = await c.activate("main").then(() => "ok", (e) => e.name);
        expect(result).toBe("StaleSessionError");
        expect(t.writes.map((w) => w.key)).toEqual(["input", "multEQ"]);
        expect(t.ends).toBe(1);
    });

    test("session must read back exactly the source and power on, otherwise nothing is written", async () => {
        for (const [prop, value] of [["beginInputOverride", undefined], ["beginPowerOverride", false]]) {
            const { c, t } = await boot2({ input: "GAME", profile });
            if (prop === "beginInputOverride") {
                const orig = t.beginProfile;
                t.beginProfile = async (i) => {
                    const out = await orig(i);
                    delete out.input; // missing source readback
                    return out;
                };
            } else {
                t[prop] = value;
            }
            await c.activate("main");
            expect(t.writes.map((w) => w.key)).toEqual(["input"]);
            expect(t.ends).toBe(1);
            expect(c.snapshot("main").warning).toMatch(/did not confirm source GAME/);
        }
    });

    test("a profile key without readback is never written; other keys still apply", async () => {
        const { c, t } = await boot2({ input: "GAME", profile });
        t.hideReadback = ["multEQ"];
        await c.activate("main");
        expect(t.writes.map((w) => w.key)).toEqual(["input", "dynamicEQ"]);
        expect(c.snapshot("main").warning).toMatch(/multEQ: readback unavailable; skipped/);
        expect(t.ends).toBe(1);
    });

    test("late beginProfile rejection after cancellation is stale: no warning, session still ended", async () => {
        const { c, t, transports } = await boot2({ input: "GAME", profile }, {}, { retryMs: 500 });
        let fail;
        t.beginGate = new Promise((_r, rej) => (fail = rej));
        const p = c.activate("main").then(() => "ok", (e) => e.name);
        await until(() => t.begins.length === 1);
        t.lost();
        fail(new Error("socket reset"));
        await expect(p).resolves.toBe("StaleSessionError");
        expect(t.ends).toBe(1);
        expect(c.snapshot("main").warning ?? "").not.toMatch(/socket reset/);
        expect(transports).toHaveLength(1);
    });

    test("opt-out: audyssey disabled skips quietly (no session, no warning, no degradation)", async () => {
        const r = await make(cfg([zoneCfg({ input: "GAME", profile })], { audyssey: false }));
        withProfileSession(r.t);
        await r.c.activate("main");
        expect(r.t.begins).toEqual([]);
        expect(r.t.writes.map((w) => w.key)).toEqual(["input"]);
        expect(r.c.snapshot("main")).toMatchObject({ status: "ready" });
        expect(r.c.snapshot("main").warning).toBeUndefined();
    });

    test("zones without a profile never open a session; ordinary transports (no beginProfile) are unchanged", async () => {
        const a = await boot2({ input: "GAME" });
        await a.c.activate("main");
        expect(a.t.begins).toEqual([]);
        decorate = undefined; // ordinary transport: no beginProfile/endProfile at all
        const b = await make(cfg([zoneCfg({ input: "GAME", profile })], { audyssey: true }), { main: { dynamicEQ: false } });
        expect(b.t.beginProfile).toBeUndefined();
        await b.c.activate("main");
        expect(b.t.zones.main.dynamicEQ).toBe(true);
        expect(b.t.calls.some((x) => x.includes("Profile"))).toBe(false);
    });

    describe("guarded restore", () => {
        const restoring = { restore: true, profile };
        const init = { main: { input: "CD", dynamicEQ: false, multEQ: "OFF" } };

        test("opens for the activated source, confirms readback, restores profile through the session then input", async () => {
            const { c, t } = await boot2({ ...restoring, input: "GAME" }, init);
            await c.activate("main");
            expect(t.begins).toEqual(["GAME"]);
            t.calls.length = 0;
            await c.standby("main");
            expect(t.begins).toEqual(["GAME", "GAME"]);
            expect(t.calls.filter((x) => x !== "read:main")).toEqual([
                "beginProfile:GAME",
                "write:main:multEQ=OFF",
                "write:main:dynamicEQ=false",
                "endProfile",
                "write:main:input=CD",
            ]);
            expect(t.ends).toBe(2);
            expect(t.zones.main).toMatchObject({ power: true, input: "CD", dynamicEQ: false, multEQ: "OFF" });
        });

        test("profile-only activation restores through the session on the same source", async () => {
            const { c, t } = await boot2(restoring, init);
            await c.activate("main");
            t.writes.length = 0;
            await c.standby("main");
            expect(t.writes.map((w) => `${w.key}=${w.value}`)).toEqual(["multEQ=OFF", "dynamicEQ=false"]);
            expect(t.begins).toEqual(["CD", "CD"]);
        });

        test("profile changed manually: fails closed with no profile or input writes", async () => {
            const { c, t } = await boot2({ ...restoring, input: "GAME" }, init);
            await c.activate("main");
            t.zones.main.dynamicEQ = false; // someone changed it
            t.writes.length = 0;
            await c.standby("main");
            expect(t.writes).toEqual([]);
            expect(t.ends).toBe(2);
            expect(t.zones.main).toMatchObject({ power: true, input: "GAME" });
            expect(c.snapshot("main").warning).toMatch(/restore skipped.*dynamicEQ/);
        });

        test("source changed manually: session is never opened and nothing is written", async () => {
            const { c, t } = await boot2({ ...restoring, input: "GAME" }, init);
            await c.activate("main");
            t.zones.main.input = "TUNER";
            t.writes.length = 0;
            await c.standby("main");
            expect(t.begins).toEqual(["GAME"]); // only the activation session
            expect(t.writes).toEqual([]);
            expect(t.zones.main.power).toBe(true);
        });

        test("profile unavailable at restore (begin fails or source differs): fail closed", async () => {
            const a = await boot2({ ...restoring, input: "GAME" }, init);
            await a.c.activate("main");
            a.t.beginError = new Error("offline");
            a.t.writes.length = 0;
            await a.c.standby("main");
            expect(a.t.writes).toEqual([]);
            expect(a.t.ends).toBe(2);
            expect(a.c.snapshot("main").warning).toMatch(/restore: profile session unavailable/);

            const b = await boot2({ ...restoring, input: "GAME" }, init);
            await b.c.activate("main");
            b.t.beginInputOverride = "TUNER";
            b.t.writes.length = 0;
            await b.c.standby("main");
            expect(b.t.writes).toEqual([]);
            expect(b.t.ends).toBe(2);
        });

        test("ambiguous write during restore fails closed: input is not restored", async () => {
            const { c, t } = await boot2({ ...restoring, input: "GAME" }, init);
            await c.activate("main");
            t.profileWriteError = new Error("timeout");
            t.writes.length = 0;
            await c.standby("main");
            expect(t.writes.map((w) => w.key)).toEqual(["multEQ"]); // one attempt, no retry, no dynamicEQ, no input
            expect(t.ends).toBe(2);
            expect(t.zones.main).toMatchObject({ power: true, input: "GAME" });
            expect(c.snapshot("main").warning).toMatch(/timeout/);
        });

        test("keys without readback are skipped on restore; with none verified nothing is restored", async () => {
            const a = await boot2({ ...restoring, input: "GAME" }, init);
            await a.c.activate("main");
            a.t.hideReadback = ["multEQ"];
            a.t.writes.length = 0;
            await a.c.standby("main");
            expect(a.t.writes.map((w) => `${w.key}=${w.value}`)).toEqual(["dynamicEQ=false", "input=CD"]);
            expect(a.c.snapshot("main").warning).toMatch(/multEQ: readback unavailable/);

            const b = await boot2({ ...restoring, input: "GAME" }, init);
            await b.c.activate("main");
            b.t.hideReadback = PROFILE_KEYS;
            b.t.writes.length = 0;
            await b.c.standby("main");
            expect(b.t.writes).toEqual([]);
            expect(b.t.zones.main.input).toBe("GAME");
        });

        test("input-only record never opens a session", async () => {
            const { c, t } = await boot2({ restore: true, input: "GAME" }, init);
            await c.activate("main");
            t.writes.length = 0;
            await c.standby("main");
            expect(t.begins).toEqual([]);
            expect(t.writes.map((w) => `${w.key}=${w.value}`)).toEqual(["input=CD"]);
        });

        test("session cancelled during restore writes nothing further and ends", async () => {
            const { c, t } = await boot2({ ...restoring, input: "GAME" }, init);
            await c.activate("main");
            const endsBefore = t.ends;
            let release;
            t.beginGate = new Promise((r) => (release = r));
            t.writes.length = 0;
            const p = c.standby("main").then(() => "ok", (e) => e.name);
            await until(() => t.begins.length === 2);
            t.lost();
            release();
            await expect(p).resolves.toBe("StaleSessionError");
            expect(t.ends).toBe(endsBefore + 1);
            expect(t.writes).toEqual([]);
        });
    });
});

describe("volume limit helper", () => {
    test("capFor uses volumeLimit(zoneConfig, receiverMax) for every volume path", async () => {
        const zone = zoneCfg({ maxDb: -20 });
        const { c, t } = await make(cfg([zone]), { main: { maxDb: -25 } });
        await c.volume("main", "absolute", -5);
        expect(volumeLimit).toHaveBeenCalledWith(zone, -25);
        expect(t.writes.at(-1).value).toBe(-25);
    });

    test("dynamic mode follows the receiver max (positive, then changing); fixed mode never exceeds 0 dB", async () => {
        const dynamic = await make(cfg([zoneCfg({ maxVolumeMode: "dynamic" })]), { main: { maxDb: 10 } });
        await dynamic.c.volume("main", "absolute", 15);
        expect(dynamic.t.writes.at(-1).value).toBe(10);
        dynamic.t.zones.main.maxDb = -30;
        await dynamic.c.volume("main", "absolute", -10);
        expect(dynamic.t.writes.at(-1).value).toBe(-30);
        dynamic.t.zones.main.maxDb = -26;
        await dynamic.c.volume("main", "absolute", -10);
        expect(dynamic.t.writes.at(-1).value).toBe(-26);

        // a receiver max that was never reported grants no extra headroom
        const unknown = await make(cfg([zoneCfg({ maxVolumeMode: "dynamic" })]));
        await unknown.c.volume("main", "absolute", 5);
        expect(unknown.t.writes.at(-1).value).toBe(0);

        const fixed = await make(cfg([zoneCfg({ maxVolumeMode: "fixed" })]), { main: { maxDb: 10 } });
        await fixed.c.volume("main", "absolute", 15);
        expect(fixed.t.writes.at(-1).value).toBe(0);
    });

    test("a full read that stops reporting a positive receiver max drops the stale headroom", async () => {
        const { c, t } = await make(cfg([zoneCfg({ maxVolumeMode: "dynamic" })]), { main: { maxDb: 10 } }, { pollMs: 100000 });
        await c.volume("main", "absolute", 15);
        expect(t.writes.at(-1).value).toBe(10);
        expect(c.snapshot("main").maxDb).toBe(10);
        t.zones.main.maxDb = undefined; // command read no longer reports it
        await c.volume("main", "absolute", 15);
        expect(t.writes.at(-1).value).toBe(0);
        expect(c.snapshot("main").maxDb).toBeUndefined();
    });

    test("a poll that stops reporting a positive max also clears it, so the dynamic cap falls back to 0", async () => {
        const { c, t } = await make(cfg([zoneCfg({ maxVolumeMode: "dynamic" })]), { main: { maxDb: 10 } }, { pollMs: 15 });
        t.zones.main.maxDb = undefined;
        await until(() => c.snapshot("main").maxDb === undefined);
        await c.volume("main", "absolute", 8);
        expect(t.writes.at(-1).value).toBe(0);
    });

    test("a tighter negative receiver max is kept when later reads omit it", async () => {
        const { c, t } = await make(cfg([zoneCfg({ maxVolumeMode: "dynamic" })]), { main: { maxDb: -30 } }, { pollMs: 15 });
        t.zones.main.maxDb = undefined;
        await new Promise((r) => setTimeout(r, 60)); // several polls
        expect(c.snapshot("main").maxDb).toBe(-30);
        await c.volume("main", "absolute", -5);
        expect(t.writes.at(-1).value).toBe(-30);
    });

    test("partial events and write confirmations never invalidate the receiver max", async () => {
        const { c, t } = await make(cfg([zoneCfg({ maxVolumeMode: "dynamic" })]), { main: { maxDb: 10 } }, { pollMs: 100000 });
        t.update("main", { volumeDb: -20 }); // event without maxDb
        expect(c.snapshot("main").maxDb).toBe(10);
        const orig = t.write.bind(t);
        t.write = async (zone, ch) => {
            const out = await orig(zone, ch);
            delete out.maxDb;
            return out;
        };
        await c.mute("main", "on"); // write confirmation without maxDb
        expect(c.snapshot("main").maxDb).toBe(10);
    });

    test("an explicit maxDb wins over dynamic mode but never exceeds the receiver max", async () => {
        const { c, t } = await make(cfg([zoneCfg({ maxVolumeMode: "dynamic", maxDb: -20 })]), { main: { maxDb: 10 } });
        await c.volume("main", "absolute", 5);
        expect(t.writes.at(-1).value).toBe(-20);
        t.zones.main.maxDb = -35;
        await c.volume("main", "absolute", 5);
        expect(t.writes.at(-1).value).toBe(-35);
    });

    test("limit also bounds startup volume and unmute", async () => {
        const a = await make(cfg([zoneCfg({ startupDb: -10, maxDb: -35 })]), { main: { power: false, volumeDb: -5 } });
        await a.c.activate("main");
        expect(a.t.zones.main.volumeDb).toBe(-35);
        const b = await make(cfg([zoneCfg({ maxDb: -35 })]), { main: { muted: true, volumeDb: -10 } });
        await b.c.mute("main", "off");
        expect(b.t.writes.map((w) => `${w.key}=${w.value}`)).toEqual(["volumeDb=-35", "muted=false"]);
    });

    test("an invalid limit fails closed: nothing is written", async () => {
        const { c, t } = await make(cfg());
        volumeLimit.mockReturnValue(NaN);
        await expect(c.volume("main", "absolute", -30)).rejects.toThrow(/limit unavailable/);
        expect(t.writes).toEqual([]);
    });
});
