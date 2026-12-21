"use strict";
const { startRoon } = require("../../dist/roon");
const { copy } = require("../../dist/roon-copy");

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeSdk() {
    const sdk = { init: undefined, discovery: { started: 0, stopped: 0, disconnected: 0 } };
    sdk.RoonApi = class {
        constructor(opts) {
            sdk.api = opts;
        }
        init_services(services) {
            sdk.init = services;
        }
        start_discovery() {
            sdk.discovery.started++;
        }
        stop_discovery() {
            sdk.discovery.stopped++;
        }
        disconnect_all() {
            sdk.discovery.disconnected++;
        }
    };
    sdk.Settings = class {
        constructor(_roon, opts) {
            this.opts = opts;
            this.updates = [];
            sdk.settings = this;
        }
        update_settings(layout) {
            this.updates.push(layout);
        }
    };
    sdk.Status = class {
        constructor() {
            this.history = [];
            sdk.status = this;
        }
        set_status(message, isError) {
            this.history.push([message, isError]);
        }
    };
    const control = (name) =>
        class {
            constructor() {
                this.devices = [];
                this.destroyed = [];
                this.updates = [];
                sdk[name] = this;
            }
            new_device(device) {
                // Same contract as the real packages: state carries a unique control_key.
                if (this.devices.some((d) => d.state.control_key === device.state.control_key)) {
                    throw new Error("Must set control key to unique id");
                }
                this.devices.push(device);
                return {
                    destroy: () => this.destroyed.push(device.state.control_key),
                    update_state: (state) => {
                        Object.assign(device.state, state);
                        this.updates.push({ ...state });
                    },
                };
            }
        };
    sdk.VolumeControl = control("volume");
    sdk.SourceControl = control("source");
    return sdk;
}

const ready = (extra = {}) => ({
    status: "ready",
    power: true,
    input: "CD",
    volumeDb: -30,
    maxDb: -10,
    muted: false,
    capabilities: { volume: true, audyssey: true, inputs: ["CD", "TV"] },
    ...extra,
});
const offline = () => ({ status: "offline", capabilities: { volume: true, audyssey: true } });

function makeController(id, zones, snapshots) {
    const subscribers = new Set();
    const controller = {
        config: { id, host: `${id}.local`, transport: "telnet", zones },
        snaps: { ...snapshots },
        subscribers,
        start: jest.fn(),
        stop: jest.fn(),
        snapshot: (zone) => controller.snaps[zone],
        subscribe: (fn) => {
            subscribers.add(fn);
            return () => subscribers.delete(fn);
        },
        volume: jest.fn(async () => {}),
        mute: jest.fn(async () => {}),
        activate: jest.fn(async () => {}),
        standby: jest.fn(async () => {}),
        emit(zone, snapshot) {
            controller.snaps[zone] = snapshot;
            for (const fn of [...subscribers]) fn(zone, snapshot);
        },
    };
    return controller;
}

const mainZone = (extra = {}) => ({ zone: "main", name: "Study", input: "CD", maxDb: -20, ...extra });
const request = () => ({
    done: [],
    send_complete(name, body) {
        this.done.push([name, body]);
    },
});

function setup({ settings, controllers = [], state = {} } = {}) {
    const sdk = makeSdk();
    const env = {
        stored: settings ?? { version: 1, receivers: [] },
        controllers,
        persisted: state,
    };
    env.options = {
        controllers: () => {
            if (env.failControllers) throw new Error("controllers unavailable");
            return env.controllers;
        },
        settings: () => {
            if (env.failSettings) throw new Error("settings unavailable");
            return env.stored;
        },
        save: jest.fn((next, dryRun) => {
            if (!dryRun) env.stored = next;
        }),
        loadState: jest.fn(() => env.persisted),
        saveState: jest.fn((value) => {
            env.persisted = value;
        }),
        paired: jest.fn(),
    };
    env.sdk = sdk;
    env.handle = startRoon(env.options, sdk);
    return env;
}

function flatten(items) {
    return items.flatMap((item) => [item, ...(item.items ? flatten(item.items) : [])]);
}
const field = (layout, setting) => flatten(layout.layout).find((item) => item.setting === setting);
const getLayout = (env) => {
    let layout;
    env.sdk.settings.opts.get_settings((l) => {
        layout = l;
    });
    return layout;
};
async function save(env, values, dryRun = false) {
    const req = request();
    env.sdk.settings.opts.save_settings(req, dryRun, { values });
    await flush();
    return req.done[0];
}
const firstForm = (extra = {}) => ({
    host: "AVR.Local",
    transport: "telnet",
    zone: "main",
    name: "Study",
    both: false,
    ...extra,
});

describe("sdk wiring", () => {
    test("registers a unique, quiet identity with all four services and starts discovery", () => {
        const env = setup();
        expect(env.sdk.api).toMatchObject({
            extension_id: "io.github.arthursoares.roon-extension-denon-marantz",
            display_name: "Denon & Marantz AVR Control",
            display_version: "0.1.0",
            publisher: "Arthur Soares",
            email: "arthursoares@users.noreply.github.com",
            log_level: "none",
        });
        expect(env.sdk.init.provided_services).toHaveLength(4);
        expect(env.sdk.discovery.started).toBe(1);
        expect(typeof env.sdk.api.core_paired).toBe("function");
        expect(typeof env.sdk.api.get_persisted_state).toBe("function");
    });

    test("persisted state goes through the host callbacks and is not aliased", () => {
        const env = setup({ state: { tokens: { core: "secret" } } });
        const loaded = env.sdk.api.get_persisted_state();
        expect(loaded).toEqual({ tokens: { core: "secret" } });
        loaded.tokens.other = "x";
        expect(env.persisted.tokens.other).toBeUndefined();
        env.sdk.api.set_persisted_state({ tokens: { core: "next" } });
        expect(env.options.saveState).toHaveBeenCalledWith({ tokens: { core: "next" } });
    });

    test("persisted state failures propagate instead of becoming empty state", () => {
        const env = setup();
        env.options.loadState.mockImplementation(() => {
            throw new Error("read failed");
        });
        expect(() => env.sdk.api.get_persisted_state()).toThrow("read failed");
        for (const bad of [null, undefined, "text", 7, ["a"]]) {
            env.options.loadState.mockImplementation(() => bad);
            expect(() => env.sdk.api.get_persisted_state()).toThrow("Invalid persisted Roon state");
        }
        env.options.loadState.mockImplementation(() => ({}));
        expect(env.sdk.api.get_persisted_state()).toEqual({});

        env.options.saveState.mockImplementation(() => {
            throw new Error("write failed");
        });
        expect(() => env.sdk.api.set_persisted_state({ tokens: {} })).toThrow("write failed");
    });

    test("pair and unpair notify the host; unrelated cores are ignored", () => {
        const env = setup();
        env.sdk.api.core_paired({ core_id: "a" });
        expect(env.options.paired).toHaveBeenLastCalledWith(true);
        env.sdk.api.core_unpaired({ core_id: "other" });
        expect(env.options.paired).toHaveBeenCalledTimes(1);
        env.sdk.api.core_unpaired({ core_id: "a" });
        expect(env.options.paired).toHaveBeenLastCalledWith(false);
        env.options.paired.mockImplementation(() => {
            throw new Error("boom");
        });
        expect(() => env.sdk.api.core_paired({ core_id: "a" })).not.toThrow();
    });

    test("stop is idempotent, releases controllers and discovery", () => {
        const c = makeController("one", [mainZone()], { main: ready() });
        const env = setup({ controllers: [c] });
        expect(c.subscribers.size).toBe(1);
        env.handle.stop();
        env.handle.stop();
        expect(c.subscribers.size).toBe(0);
        expect(env.sdk.discovery.stopped).toBe(1);
        expect(env.sdk.discovery.disconnected).toBe(1);
        expect(env.sdk.volume.destroyed).toEqual(["one:main:volume"]);
        env.handle.refresh();
        expect(env.sdk.volume.devices).toHaveLength(1);
    });
});

describe("controls", () => {
    test("register with stable receiver:zone:control keys from live state", () => {
        const c = makeController("one", [mainZone()], { main: ready() });
        const env = setup({ controllers: [c] });
        expect(env.sdk.volume.devices.map((d) => d.state.control_key)).toEqual(["one:main:volume"]);
        expect(env.sdk.source.devices.map((d) => d.state.control_key)).toEqual(["one:main:source"]);
        expect(env.sdk.volume.devices[0].state).toMatchObject({
            display_name: "Study",
            volume_type: "db",
            volume_value: -30,
            is_muted: false,
        });
        expect(env.sdk.source.devices[0].state).toMatchObject({ supports_standby: true, status: "selected" });
    });

    test("advertised volume ceiling matches the controller: min(zone maxDb ?? 0, receiver maxDb)", () => {
        const cases = [
            [undefined, 10, 0], // receiver would allow more; default cap is 0 dB, never +18
            [undefined, undefined, 0],
            [-20, -10, -20],
            [-5, -30, -30],
        ];
        for (const [zoneMax, receiverMax, expected] of cases) {
            const zone = { zone: "main", name: "Study" };
            if (zoneMax !== undefined) zone.maxDb = zoneMax;
            const c = makeController("one", [zone], { main: ready({ maxDb: receiverMax }) });
            const env = setup({ controllers: [c] });
            expect(env.sdk.volume.devices[0].state.volume_max).toBe(expected);
        }
    });

    test("first configuration with no input still renders power and volume controls", () => {
        const zone = { zone: "main", name: "Study" };
        const c = makeController("one", [zone], { main: offline() });
        const env = setup({ controllers: [c] });
        // Power control is available immediately but honest about being unconfirmed.
        expect(env.sdk.source.devices[0].state.status).toBe("indeterminate");
        expect(env.sdk.volume.devices).toHaveLength(0);
        c.emit("main", ready({ input: "TV", maxDb: undefined }));
        expect(env.sdk.source.devices[0].state.status).toBe("selected");
        expect(env.sdk.volume.devices[0].state.control_key).toBe("one:main:volume");
        expect(env.sdk.volume.devices[0].state.volume_max).toBe(0);
    });

    test("live updates are pushed only when something changed", () => {
        const c = makeController("one", [mainZone()], { main: ready() });
        const env = setup({ controllers: [c] });
        c.emit("main", ready());
        expect(env.sdk.volume.updates).toHaveLength(0);
        c.emit("main", ready({ volumeDb: -28, muted: true }));
        expect(env.sdk.volume.updates).toEqual([expect.objectContaining({ volume_value: -28, is_muted: true })]);
        c.emit("main", ready({ input: "TV" }));
        expect(env.sdk.source.updates).toEqual([expect.objectContaining({ status: "deselected" })]);
        c.emit("main", ready({ power: false }));
        expect(env.sdk.source.updates.at(-1)).toMatchObject({ status: "standby" });
    });

    test("controls survive a transient offline without false success or stale state", async () => {
        const c = makeController("one", [mainZone()], { main: ready() });
        const env = setup({ controllers: [c] });
        c.emit("main", offline());
        expect(env.sdk.volume.destroyed).toEqual([]);
        expect(env.sdk.source.destroyed).toEqual([]);
        expect(env.sdk.volume.devices[0].state.volume_value).toBe(-30);
        expect(env.sdk.source.devices[0].state.status).toBe("indeterminate");

        const reqs = [request(), request(), request(), request()];
        env.sdk.volume.devices[0].set_volume(reqs[0], "absolute", -25);
        env.sdk.volume.devices[0].set_mute(reqs[1], "toggle");
        env.sdk.source.devices[0].convenience_switch(reqs[2]);
        env.sdk.source.devices[0].standby(reqs[3]);
        await flush();
        for (const r of reqs) expect(r.done).toEqual([["Failed", undefined]]);
        expect(c.volume).not.toHaveBeenCalled();
        expect(c.mute).not.toHaveBeenCalled();
        expect(c.activate).not.toHaveBeenCalled();
        expect(c.standby).not.toHaveBeenCalled();

        c.emit("main", ready({ volumeDb: -26 }));
        expect(env.sdk.volume.devices[0].state.volume_value).toBe(-26);
        expect(env.sdk.source.devices[0].state.status).toBe("selected");
        const after = request();
        env.sdk.volume.devices[0].set_volume(after, "absolute", -25);
        await flush();
        expect(after.done[0][0]).toBe("Success");
    });

    test("volume callbacks: clamp absolute, relative, relative_step, bad input", async () => {
        const c = makeController("one", [mainZone()], { main: ready() });
        const env = setup({ controllers: [c] });
        const device = env.sdk.volume.devices[0];
        const run = async (mode, value) => {
            const req = request();
            device.set_volume(req, mode, value);
            await flush();
            return req.done;
        };
        expect(await run("absolute", -25)).toEqual([["Success", undefined]]);
        expect(c.volume).toHaveBeenLastCalledWith("main", "absolute", -25);
        await run("absolute", -5); // above the advertised -20 ceiling
        expect(c.volume).toHaveBeenLastCalledWith("main", "absolute", -20);
        await run("absolute", -200);
        expect(c.volume).toHaveBeenLastCalledWith("main", "absolute", -79.5);
        await run("relative", 1.5);
        expect(c.volume).toHaveBeenLastCalledWith("main", "relative", 1.5);
        await run("relative_step", -3);
        expect(c.volume).toHaveBeenLastCalledWith("main", "relative", -1.5);
        const calls = c.volume.mock.calls.length;
        expect(await run("absolute", "loud")).toEqual([["Failed", undefined]]);
        expect(await run("absolute", NaN)).toEqual([["Failed", undefined]]);
        expect(await run("sideways", 1)).toEqual([["Failed", undefined]]);
        expect(c.volume).toHaveBeenCalledTimes(calls);
    });

    test("mute callbacks honour the requested mode instead of always toggling", async () => {
        const c = makeController("one", [mainZone()], { main: ready() });
        const env = setup({ controllers: [c] });
        const device = env.sdk.volume.devices[0];
        for (const [mode, expected] of [
            ["on", "on"],
            ["mute", "on"],
            ["off", "off"],
            ["unmute", "off"],
            ["toggle", "toggle"],
        ]) {
            const req = request();
            device.set_mute(req, mode);
            await flush();
            expect(req.done[0][0]).toBe("Success");
            expect(c.mute).toHaveBeenLastCalledWith("main", expected);
        }
        const bogus = request();
        const before = c.mute.mock.calls.length;
        device.set_mute(bogus, "wiggle");
        await flush();
        expect(bogus.done).toEqual([["Failed", undefined]]);
        expect(c.mute).toHaveBeenCalledTimes(before);
    });

    test("source callbacks activate and standby; rejected writes report Failed exactly once", async () => {
        const c = makeController("one", [mainZone()], { main: ready() });
        const env = setup({ controllers: [c] });
        const device = env.sdk.source.devices[0];
        const a = request();
        device.convenience_switch(a);
        const s = request();
        device.standby(s);
        await flush();
        expect(a.done).toEqual([["Success", undefined]]);
        expect(s.done).toEqual([["Success", undefined]]);
        expect(c.activate).toHaveBeenCalledWith("main");
        expect(c.standby).toHaveBeenCalledWith("main");

        c.standby.mockRejectedValue(new Error("timeout"));
        c.activate.mockImplementation(() => {
            throw new Error("sync failure");
        });
        const failed = [request(), request()];
        device.standby(failed[0]);
        device.convenience_switch(failed[1]);
        await flush();
        for (const r of failed) expect(r.done).toEqual([["Failed", undefined]]);
    });

    test("refresh follows controller replacement and never writes through a stale controller", async () => {
        const old = makeController("one", [mainZone()], { main: ready() });
        const env = setup({ controllers: [old] });
        const device = env.sdk.volume.devices[0];

        const replacement = makeController("one", [mainZone({ name: "Den" })], { main: ready({ volumeDb: -22 }) });
        env.controllers = [replacement];
        env.handle.refresh();
        expect(old.subscribers.size).toBe(0);
        expect(replacement.subscribers.size).toBe(1);
        expect(env.sdk.volume.devices).toHaveLength(1); // same control_key is reused, not re-registered
        expect(device.state).toMatchObject({ display_name: "Den", volume_value: -22 });

        const req = request();
        device.set_volume(req, "absolute", -25);
        await flush();
        expect(req.done[0][0]).toBe("Success");
        expect(old.volume).not.toHaveBeenCalled();
        expect(replacement.volume).toHaveBeenCalledWith("main", "absolute", -25);

        old.emit("main", ready({ volumeDb: -1 }));
        expect(device.state.volume_value).toBe(-22);
    });

    test("controls for removed receivers/zones are destroyed; writes to them fail", async () => {
        const c = makeController("one", [mainZone(), { zone: "zone2", name: "Patio" }], {
            main: ready(),
            zone2: ready({ input: undefined }),
        });
        const env = setup({ controllers: [c] });
        const keys = env.sdk.volume.devices.map((d) => d.state.control_key).sort();
        expect(keys).toEqual(["one:main:volume", "one:zone2:volume"]);
        const zone2Source = env.sdk.source.devices.find((d) => d.state.control_key === "one:zone2:source");

        const smaller = makeController("one", [mainZone()], { main: ready() });
        env.controllers = [smaller];
        env.handle.refresh();
        expect(env.sdk.volume.destroyed).toEqual(["one:zone2:volume"]);
        expect(env.sdk.source.destroyed).toEqual(["one:zone2:source"]);
        const req = request();
        zone2Source.standby(req);
        await flush();
        expect(req.done).toEqual([["Failed", undefined]]);

        env.controllers = [];
        env.handle.refresh();
        expect(env.sdk.volume.destroyed).toContain("one:main:volume");
    });

    test("a failing controller list keeps registered controls", () => {
        const c = makeController("one", [mainZone()], { main: ready() });
        const env = setup({ controllers: [c] });
        env.failControllers = true;
        expect(() => env.handle.refresh()).not.toThrow();
        expect(env.sdk.volume.destroyed).toEqual([]);
        expect(env.sdk.source.destroyed).toEqual([]);
        env.failControllers = false;
        env.handle.refresh();
        expect(env.sdk.volume.destroyed).toEqual([]);
        expect(c.subscribers.size).toBe(1);
    });
});

describe("status", () => {
    test("reports unconfigured, ready and offline", () => {
        const c = makeController("one", [mainZone()], { main: ready() });
        const env = setup({ controllers: [c] });
        expect(env.sdk.status.history.at(-1)).toEqual([`Study: ${copy.ready}`, false]);
        c.emit("main", ready({ status: "degraded" }));
        expect(env.sdk.status.history.at(-1)).toEqual([`Study: ${copy.degraded}`, true]);
        c.emit("main", offline());
        expect(env.sdk.status.history.at(-1)).toEqual([`Study: ${copy.offline}`, true]);

        const empty = setup();
        expect(empty.sdk.status.history).toEqual([[copy.unconfigured, false]]);
    });

    test("status never contains hosts or tokens", () => {
        const c = makeController("one", [mainZone()], { main: ready() });
        const env = setup({ controllers: [c], state: { tokens: { one: "TOKEN-123" } } });
        const text = JSON.stringify(env.sdk.status.history);
        expect(text).not.toMatch(/one\.local|TOKEN-123/);
    });
});

describe("settings", () => {
    const stored = () => ({
        version: 1,
        receivers: [
            {
                id: "main-room",
                host: "avr.local",
                transport: "telnet",
                port: 23,
                inputs: ["CD", "TV"],
                audyssey: true,
                zones: [
                    {
                        zone: "main",
                        name: "Study",
                        input: "CD",
                        maxDb: -20,
                        startupDb: -40,
                        restore: true,
                        profile: { dynamicEQ: true, dynamicVolume: "MED", referenceLevel: 5, multEQ: "FLAT" },
                    },
                    { zone: "zone2", name: "Patio", powerOffBoth: false },
                ],
            },
            { id: "other", host: "other.local", transport: "http", zones: [{ zone: "main", name: "Den" }] },
        ],
    });

    test("get is read-only and shows the first receiver", () => {
        const c = makeController("main-room", stored().receivers[0].zones, { main: ready(), zone2: ready() });
        const env = setup({ settings: stored(), controllers: [c] });
        const before = JSON.stringify(env.stored);
        const layout = getLayout(env);
        expect(env.options.save).not.toHaveBeenCalled();
        expect(JSON.stringify(env.stored)).toBe(before);
        expect(layout.has_error).toBe(false);
        expect(layout.values).toMatchObject({
            host: "avr.local",
            transport: "telnet",
            zone: "main",
            name: "Study",
            input: "CD",
            maximum: "-20",
            startup: "-40",
            audyssey: true,
            dynamicEQ: true,
            dynamicVolume: "MED",
            referenceLevel: 5,
            restore: true,
        });
        expect(field(layout, "input").values.map((v) => v.value)).toEqual(["", "CD", "TV"]);
        expect(field(layout, "dynamicVolume")).toBeDefined();
        expect(layout.layout[0]).toEqual({ type: "label", title: copy.ready });
    });

    test("unconfigured get offers a first-setup form without errors", () => {
        const env = setup();
        const layout = getLayout(env);
        expect(layout.has_error).toBe(false);
        expect(layout.layout[0]).toEqual({ type: "label", title: copy.unconfigured });
        expect(field(layout, "host")).toMatchObject({ type: "string" });
        expect(field(layout, "input")).toMatchObject({ type: "dropdown" });
        // The original option set is present: power-off behaviour, max-volume mode, Audyssey group.
        expect(field(layout, "both").values).toEqual([
            { title: copy.allZones, value: true },
            { title: copy.selectedZone, value: false },
        ]);
        expect(field(layout, "maxVolumeMode").values.map((v) => v.value)).toEqual(["dynamic", "fixed", "custom"]);
        expect(layout.values).toMatchObject({ maxVolumeMode: "fixed", both: false, audyssey: false });
        expect(field(layout, "maximum")).toBeUndefined(); // only shown for a custom limit
        expect(layout.layout.find((i) => i.type === "group").title).toBe(copy.audyssey);
        expect(field(layout, "dynamicVolume").values.map((v) => v.title)).toEqual([copy.off, copy.light, copy.medium, copy.heavy]);
        expect(field(layout, "dynamicEQ").values.map((v) => v.title)).toEqual([copy.off, copy.on]);
        expect(field(layout, "referenceLevel").values.map((v) => v.title)).toEqual(["0 dB", "5 dB", "10 dB", "15 dB"]);
    });

    test("first setup saves a minimal normalised receiver", async () => {
        const env = setup();
        const [name, body] = await save(env, firstForm());
        expect(name).toBe("Success");
        expect(body.settings.has_error).toBe(false);
        expect(env.options.save).toHaveBeenCalledTimes(1);
        const [next, dryRun] = env.options.save.mock.calls[0];
        expect(dryRun).toBe(false);
        expect(next).toEqual({
            version: 1,
            receivers: [
                { id: "receiver-1", host: "avr.local", transport: "telnet", zones: [{ zone: "main", name: "Study" }] },
            ],
        });
        expect(env.sdk.settings.updates).toHaveLength(1);
    });

    test("dry run validates through the host but does not persist or broadcast", async () => {
        const env = setup();
        const [name] = await save(env, firstForm(), true);
        expect(name).toBe("Success");
        expect(env.options.save).toHaveBeenCalledWith(expect.anything(), true);
        expect(env.stored.receivers).toHaveLength(0);
        expect(env.sdk.settings.updates).toHaveLength(0);

        env.options.save.mockImplementation(() => {
            throw new Error("duplicate host");
        });
        const [rejected, body] = await save(env, firstForm(), true);
        expect(rejected).toBe("NotValid");
        expect(body.settings.has_error).toBe(true);
    });

    test("invalid values are rejected field by field and never reach the host", async () => {
        const env = setup({ settings: stored() });
        const bad = [
            ["host", ""],
            ["host", "not a host!"],
            ["name", "  "],
            ["transport", "serial"],
            ["zone", "zone9"],
            ["input", "NOPE"], // not in the receiver's input list
            ["maximum", "5"], // above 0 dB
            ["maximum", "-30.3"], // not a 0.5 step
            ["maximum", "loud"],
            ["startup", "-10"], // above the -20 maximum
            ["both", "yes"],
            ["dynamicVolume", "ULTRA"],
            ["referenceLevel", 7],
        ];
        for (const [key, value] of bad) {
            const [name, body] = await save(env, { ...getLayout(env).values, [key]: value });
            expect([key, value, name]).toEqual([key, value, "NotValid"]);
            expect(field(body.settings, key).error).toBe(copy.invalid);
            expect(body.settings.values[key]).toBe(value); // user input is echoed, not lost
        }
        expect(env.options.save).not.toHaveBeenCalled();
    });

    test("saving preserves advanced receivers, zones, ports, inputs and profile keys", async () => {
        const env = setup({ settings: stored() });
        const form = { ...getLayout(env).values, name: "Library", maximum: "-25.5", dynamicVolume: "HEV" };
        const [name] = await save(env, form);
        expect(name).toBe("Success");
        const [next] = env.options.save.mock.calls[0];
        const expected = stored();
        Object.assign(expected.receivers[0].zones[0], { name: "Library", maxDb: -25.5 });
        expected.receivers[0].zones[0].profile.dynamicVolume = "HEV";
        expect(next).toEqual(expected);
        expect(next.receivers[1]).toEqual(stored().receivers[1]);
        expect(next.receivers[0].zones[1]).toEqual({ zone: "zone2", name: "Patio", powerOffBoth: false });
    });

    test("optional fields the user left at their displayed default are not materialised", async () => {
        const settings = { version: 1, receivers: [{ id: "a", host: "a.local", transport: "telnet", zones: [{ zone: "main", name: "A" }] }] };
        const env = setup({ settings });
        await save(env, getLayout(env).values);
        expect(env.options.save.mock.calls[0][0]).toEqual(settings);
    });

    test("enabling Audyssey writes a profile; disabling keeps the stored one", async () => {
        const settings = { version: 1, receivers: [{ id: "a", host: "a.local", transport: "telnet", zones: [{ zone: "main", name: "A" }] }] };
        const env = setup({ settings });
        await save(env, { ...getLayout(env).values, audyssey: true, dynamicEQ: true, dynamicVolume: "LIT", referenceLevel: 10 });
        const [on] = env.options.save.mock.calls[0];
        expect(on.receivers[0].audyssey).toBe(true);
        expect(on.receivers[0].zones[0].profile).toEqual({ dynamicEQ: true, dynamicVolume: "LIT", referenceLevel: 10 });

        env.options.save.mockClear();
        await save(env, { ...getLayout(env).values, audyssey: false });
        const [off] = env.options.save.mock.calls[0];
        expect(off.receivers[0].audyssey).toBe(false);
        expect(off.receivers[0].zones[0].profile).toEqual(on.receivers[0].zones[0].profile);
    });

    test("with both zones configured either can be edited without touching the other", async () => {
        const env = setup({ settings: stored() });
        const mainValues = getLayout(env).values;
        expect(mainValues.editing).toBe("main");

        // Switching zones reloads that zone's stored values and saves nothing.
        const [switched, loaded] = await save(env, { ...mainValues, zone: "zone2", name: "typed on main" }, true);
        expect(switched).toBe("Success");
        expect(env.options.save).not.toHaveBeenCalled();
        expect(loaded.settings.values).toMatchObject({ zone: "zone2", editing: "zone2", name: "Patio", both: false, host: "avr.local" });
        for (const hidden of ["input", "startup", "maximum", "maxVolumeMode", "restore", "audyssey", "dynamicEQ", "customInput"]) {
            expect(field(loaded.settings, hidden)).toBeUndefined();
        }
        expect(field(loaded.settings, "both")).toBeDefined();
        // Receiver-level host/transport edits survive the switch.
        const [, kept] = await save(env, { ...mainValues, zone: "zone2", host: "new.local" }, true);
        expect(kept.settings.values.host).toBe("new.local");

        // Editing zone 2 changes only zone 2, even if stale clients submit hidden junk.
        const [name] = await save(env, { ...loaded.settings.values, name: "Deck", both: true, input: "!!", startup: "9", maximum: "junk" });
        expect(name).toBe("Success");
        const [next] = env.options.save.mock.calls[0];
        const expected = stored();
        expected.receivers[0].zones[1] = { zone: "zone2", name: "Deck", powerOffBoth: true };
        expect(next).toEqual(expected);
        expect(next.receivers[0].zones[0]).toEqual(stored().receivers[0].zones[0]);

        // Switching back loads main's stored values, which are never replaced by zone 2's.
        const [, back] = await save(env, { ...loaded.settings.values, zone: "main" }, true);
        expect(back.settings.values).toMatchObject({ zone: "main", name: "Study", input: "CD", maximum: "-20", startup: "-40", restore: true });
    });

    test("a real (non-dry) save that switches zones is refused, not reported as Success", async () => {
        const env = setup({ settings: stored() });
        const mainValues = getLayout(env).values;
        const [name, body] = await save(env, { ...mainValues, zone: "zone2", name: "stale edit", both: true }, false);
        expect(name).toBe("NotValid");
        expect(body.settings.has_error).toBe(true);
        expect(env.options.save).not.toHaveBeenCalled();
        expect(env.stored).toEqual(stored());
        expect(env.sdk.settings.updates).toHaveLength(0);
        // The reloaded target values come back (not the stale typed ones) ...
        expect(body.settings.values).toMatchObject({ zone: "zone2", editing: "zone2", name: "Patio", both: false });

        // ... and resubmitting them is an ordinary save of the target zone only.
        const [again] = await save(env, { ...body.settings.values, name: "Deck" }, false);
        expect(again).toBe("Success");
        const [next] = env.options.save.mock.calls[0];
        const expected = stored();
        expected.receivers[0].zones[1].name = "Deck";
        expect(next).toEqual(expected);

        // Dry runs still just reload and succeed.
        env.options.save.mockClear();
        const [dry, reload] = await save(env, { ...mainValues, zone: "zone2" }, true);
        expect(dry).toBe("Success");
        expect(reload.settings.has_error).toBe(false);
        expect(env.options.save).not.toHaveBeenCalled();
    });

    test("zone 2 omits unsupported fields and hides their controls", async () => {
        const single = {
            version: 1,
            receivers: [
                {
                    id: "a",
                    host: "a.local",
                    transport: "telnet",
                    zones: [{ zone: "main", name: "A", input: "CD", startupDb: -40, restore: true, maxDb: -20, profile: { dynamicEQ: true } }],
                },
            ],
        };
        const other = setup({ settings: single });
        const [name, res] = await save(other, { ...getLayout(other).values, zone: "zone2", name: "Patio" });
        expect(name).toBe("Success");
        expect(other.options.save.mock.calls[0][0].receivers[0].zones[0]).toEqual({ zone: "zone2", name: "Patio", maxDb: -20 });
        for (const hidden of ["input", "startup", "maximum", "maxVolumeMode", "restore", "audyssey", "dynamicEQ"]) {
            expect(field(res.settings, hidden)).toBeUndefined();
        }
        expect(field(res.settings, "both")).toBeDefined();
        // Hidden fields are ignored even if a stale client still submits junk for them.
        other.options.save.mockClear();
        const [again] = await save(other, { ...getLayout(other).values, input: "!!", startup: "9", restore: "x", maximum: "junk" });
        expect(again).toBe("Success");
        expect(other.options.save.mock.calls[0][0].receivers[0].zones[0]).toEqual({ zone: "zone2", name: "Patio", maxDb: -20 });
    });

    describe("input", () => {
        const single = (input, extra = {}) => ({
            version: 1,
            receivers: [
                { id: "a", host: "a.local", transport: "telnet", zones: [{ zone: "main", name: "A", ...(input ? { input } : {}) }], ...extra },
            ],
        });
        const codes = (layout) => field(layout, "input").values.map((v) => v.value);

        test("is a labelled dropdown of the original codes, including MPLAY and legacy SMPLAY", () => {
            const env = setup({ settings: single("CD") });
            const layout = getLayout(env);
            const input = field(layout, "input");
            expect(input).toMatchObject({ type: "dropdown", title: copy.input });
            expect(codes(layout)).toEqual(expect.arrayContaining(["", "CD", "TUNER", "SAT/CBL", "MPLAY", "SMPLAY", "NET/USB", "USB/IPOD", "V.AUX", "BD", ":custom"]));
            expect(input.values.find((v) => v.value === "MPLAY").title).toMatch(/Media Player.*MPLAY/);
            expect(input.values.find((v) => v.value === ":custom").title).toBe(copy.custom);
            expect(layout.values).toMatchObject({ input: "CD", customInput: "" });
            expect(field(layout, "customInput")).toBeUndefined();
        });

        test("any valid code can be switched to via Other + text, and stays editable", async () => {
            // The controller only advertises (or has only observed) the current input.
            const settings = single("CD");
            const c = makeController("a", settings.receivers[0].zones, {
                main: ready({ capabilities: { volume: true, audyssey: false, inputs: ["CD"] } }),
            });
            const env = setup({ settings, controllers: [c] });

            // Choosing "Other" reveals the text box (dry run), then saving normalises the code.
            const [, reveal] = await save(env, { ...getLayout(env).values, input: ":custom" }, true);
            expect(field(reveal.settings, "customInput")).toMatchObject({ type: "string", title: copy.customInput });
            const [bad] = await save(env, { ...reveal.settings.values, customInput: "has space" }, true);
            expect(bad).toBe("NotValid");
            const [empty, emptyBody] = await save(env, { ...reveal.settings.values, customInput: "" }, true);
            expect(empty).toBe("NotValid");
            expect(field(emptyBody.settings, "customInput").error).toBe(copy.invalid);

            const [name, body] = await save(env, { ...reveal.settings.values, customInput: " foo.1/x " });
            expect(name).toBe("Success");
            expect(env.stored.receivers[0].zones[0].input).toBe("FOO.1/X");
            // The stored custom code reloads as Other + text, and can be changed again.
            const again = getLayout(env);
            expect(again.values).toMatchObject({ input: ":custom", customInput: "FOO.1/X" });
            expect(field(again, "customInput")).toBeDefined();
            expect(body.settings.values).toMatchObject({ input: ":custom", customInput: "FOO.1/X" });
            await save(env, { ...again.values, customInput: "AUX9" });
            expect(env.stored.receivers[0].zones[0].input).toBe("AUX9");
            // Switching to a standard code, or none, drops the typed code.
            await save(env, { ...getLayout(env).values, input: "MPLAY" });
            expect(env.stored.receivers[0].zones[0].input).toBe("MPLAY");
            await save(env, { ...getLayout(env).values, input: "" });
            expect(env.stored.receivers[0].zones[0]).not.toHaveProperty("input");
        });

        test("HTTP receivers are not restricted to the observed input", async () => {
            const env = setup({ settings: single("CD", { transport: "http" }) });
            expect(codes(getLayout(env))).toContain("MPLAY");
            expect(codes(getLayout(env))).toContain(":custom");
            const [name] = await save(env, { ...getLayout(env).values, input: "MPLAY" });
            expect(name).toBe("Success");
        });

        test("an explicit inputs allowlist restricts the dropdown and rejects Other", async () => {
            const env = setup({ settings: single("CD", { inputs: ["CD", "TV"] }) });
            const layout = getLayout(env);
            expect(codes(layout)).toEqual(["", "CD", "TV"]);
            expect(field(layout, "customInput")).toBeUndefined();
            for (const bad of ["MPLAY", ":custom"]) {
                const [name, body] = await save(env, { ...layout.values, input: bad, customInput: "TV" }, true);
                expect([bad, name]).toEqual([bad, "NotValid"]);
                expect(field(body.settings, "input").error).toBe(copy.invalid);
            }
            const [ok] = await save(env, { ...layout.values, input: "TV" });
            expect(ok).toBe("Success");
            // A stored code outside the allowlist stays visible rather than vanishing.
            const stale = setup({ settings: single("GAME", { inputs: ["CD"] }) });
            expect(codes(getLayout(stale))).toEqual(["", "CD", "GAME"]);
        });

        test("an explicit empty inputs list allows only none", async () => {
            const env = setup({ settings: single("", { inputs: [] }) });
            const layout = getLayout(env);
            expect(codes(layout)).toEqual([""]);
            expect(field(layout, "customInput")).toBeUndefined();
            const [none] = await save(env, layout.values);
            expect(none).toBe("Success");
            for (const bad of ["CD", ":custom"]) {
                const [name, body] = await save(env, { ...layout.values, input: bad, customInput: "CD" }, true);
                expect([bad, name]).toEqual([bad, "NotValid"]);
                expect(field(body.settings, "input").error).toBe(copy.invalid);
            }
            // A stored legacy value is still shown (it is genuinely stored), nothing else is.
            const legacy = setup({ settings: single("GAME", { inputs: [] }) });
            expect(codes(getLayout(legacy))).toEqual(["", "GAME"]);
        });

        test("a rejected submitted input is never added to the offered choices", async () => {
            const env = setup({ settings: single("GAME", { inputs: ["CD", "TV"] }) });
            const layout = getLayout(env);
            expect(codes(layout)).toEqual(["", "CD", "TV", "GAME"]);
            const [name, body] = await save(env, { ...layout.values, input: "NOPE" }, true);
            expect(name).toBe("NotValid");
            expect(codes(body.settings)).toEqual(["", "CD", "TV", "GAME"]); // only the genuinely stored legacy code
            expect(body.settings.values.input).toBe("NOPE"); // echoed for the user, but not offered
            const [, real] = await save(env, { ...layout.values, input: "NOPE" }, false);
            expect(codes(real.settings)).not.toContain("NOPE");

            const clean = setup({ settings: single("CD", { inputs: ["CD", "TV"] }) });
            const [, rejected] = await save(clean, { ...getLayout(clean).values, input: "NOPE" }, true);
            expect(codes(rejected.settings)).toEqual(["", "CD", "TV"]);
        });

        test("codes follow the settings schema: no spaces", async () => {
            const env = setup();
            for (const bad of ["SAT CBL", "-CD", "A".repeat(32)]) {
                const [name] = await save(env, firstForm({ input: ":custom", customInput: bad }), true);
                expect([bad, name]).toEqual([bad, "NotValid"]);
            }
            for (const ok of ["SAT/CBL", "AUX1", "NET_1.2-x", "A".repeat(31)]) {
                const [name] = await save(env, firstForm({ input: ":custom", customInput: ok }), true);
                expect([ok, name]).toEqual([ok, "Success"]);
            }
        });
    });

    describe("maximum volume mode", () => {
        const zoneWith = (extra) => ({
            version: 1,
            receivers: [{ id: "a", host: "a.local", transport: "telnet", zones: [{ zone: "main", name: "A", ...extra }] }],
        });
        const savedZone = (env) => env.options.save.mock.calls.at(-1)[0].receivers[0].zones[0];

        test("is inferred: a stored cap is custom, no mode and no cap shows fixed", () => {
            const custom = getLayout(setup({ settings: zoneWith({ maxDb: -15 }) }));
            expect(custom.values).toMatchObject({ maxVolumeMode: "custom", maximum: "-15" });
            expect(field(custom, "maximum")).toMatchObject({ title: copy.customLimit });
            expect(getLayout(setup({ settings: zoneWith({}) })).values.maxVolumeMode).toBe("fixed");
            expect(getLayout(setup({ settings: zoneWith({ maxVolumeMode: "fixed" }) })).values.maxVolumeMode).toBe("fixed");
            const dynamic = getLayout(setup({ settings: zoneWith({ maxVolumeMode: "dynamic" }) }));
            expect(dynamic.values.maxVolumeMode).toBe("dynamic");
            expect(field(dynamic, "maximum")).toBeUndefined();
        });

        test("an unrelated save keeps the user's custom cap and defaults stay omitted", async () => {
            const env = setup({ settings: zoneWith({ maxDb: -15 }) });
            await save(env, { ...getLayout(env).values, name: "Renamed" });
            expect(savedZone(env)).toEqual({ zone: "main", name: "Renamed", maxDb: -15 });

            const plain = setup({ settings: zoneWith({}) });
            await save(plain, { ...getLayout(plain).values, name: "Renamed" });
            expect(savedZone(plain)).toEqual({ zone: "main", name: "Renamed" });
        });

        test("serialises maxVolumeMode only for dynamic/fixed and maxDb only for custom", async () => {
            const env = setup({ settings: zoneWith({ maxDb: -15 }) });
            await save(env, { ...getLayout(env).values, maxVolumeMode: "dynamic" });
            expect(savedZone(env)).toEqual({ zone: "main", name: "A", maxVolumeMode: "dynamic" });

            // Fixed is the default: omitted unless a mode was already stored.
            const capped = setup({ settings: zoneWith({ maxDb: -15 }) });
            await save(capped, { ...getLayout(capped).values, maxVolumeMode: "fixed" });
            expect(savedZone(capped)).toEqual({ zone: "main", name: "A" });
            const explicit = setup({ settings: zoneWith({ maxVolumeMode: "dynamic" }) });
            await save(explicit, { ...getLayout(explicit).values, maxVolumeMode: "fixed" });
            expect(savedZone(explicit)).toEqual({ zone: "main", name: "A", maxVolumeMode: "fixed" });

            const custom = setup({ settings: zoneWith({ maxVolumeMode: "dynamic" }) });
            await save(custom, { ...getLayout(custom).values, maxVolumeMode: "custom", maximum: "-25.5" });
            expect(savedZone(custom)).toEqual({ zone: "main", name: "A", maxDb: -25.5 });
        });

        test("custom needs a valid limit; switching modes keeps the typed cap until saved", async () => {
            const env = setup({ settings: zoneWith({ maxDb: -15 }) });
            const start = getLayout(env).values;
            for (const bad of ["", "5", "-80", "-30.3", "loud"]) {
                const [name, body] = await save(env, { ...start, maximum: bad }, true);
                expect([bad, name]).toEqual([bad, "NotValid"]);
                expect(field(body.settings, "maximum").error).toBe(copy.invalid);
            }
            // Dry-run through fixed and back: the custom cap is still there.
            const [, fixed] = await save(env, { ...start, maxVolumeMode: "fixed" }, true);
            expect(fixed.settings.values.maximum).toBe("-15");
            expect(field(fixed.settings, "maximum")).toBeUndefined();
            const [, again] = await save(env, { ...fixed.settings.values, maxVolumeMode: "custom" }, true);
            expect(again.settings.values).toMatchObject({ maxVolumeMode: "custom", maximum: "-15" });
            expect(field(again.settings, "maximum")).toBeDefined();
            // An invalid leftover custom value does not block the other modes.
            const [ok] = await save(env, { ...start, maxVolumeMode: "dynamic", maximum: "loud" }, true);
            expect(ok).toBe("Success");
        });

        test("wake volume is checked against the custom cap, or 0 dB otherwise", async () => {
            const env = setup({ settings: zoneWith({ maxDb: -30 }) });
            const [bad] = await save(env, { ...getLayout(env).values, startup: "-20" }, true);
            expect(bad).toBe("NotValid");
            const [good] = await save(env, { ...getLayout(env).values, startup: "-35" }, true);
            expect(good).toBe("Success");
            const [fixed] = await save(env, { ...getLayout(env).values, maxVolumeMode: "fixed", startup: "-20" }, true);
            expect(fixed).toBe("Success");
        });
    });

    describe("Audyssey group", () => {
        test("is visible for Main on HTTP, with an explanatory subtitle, and keeps profiles", async () => {
            const http = stored();
            http.receivers[0].transport = "http";
            const env = setup({ settings: http });
            const layout = getLayout(env);
            const group = layout.layout.find((i) => i.type === "group");
            expect(group.items.map((i) => i.setting)).toEqual(["audyssey", "dynamicEQ", "dynamicVolume", "referenceLevel"]);
            expect(field(layout, "audyssey")).toMatchObject({ title: copy.applyProfile, subtitle: copy.httpProfile });
            const telnet = getLayout(setup({ settings: stored() }));
            expect(field(telnet, "audyssey").subtitle).toBeUndefined();

            const [name] = await save(env, { ...layout.values, dynamicVolume: "HEV" });
            expect(name).toBe("Success");
            const [next] = env.options.save.mock.calls[0];
            expect(next.receivers[0]).toMatchObject({ transport: "http", audyssey: true });
            expect(next.receivers[0].zones[0].profile).toEqual({ dynamicEQ: true, dynamicVolume: "HEV", referenceLevel: 5, multEQ: "FLAT" });
        });

        test("profiles survive a transport change in both directions; apply needs the explicit toggle", async () => {
            const env = setup({ settings: stored() });
            await save(env, { ...getLayout(env).values, transport: "http" });
            expect(env.options.save.mock.calls[0][0].receivers[0].zones[0].profile).toEqual(stored().receivers[0].zones[0].profile);
            expect(env.options.save.mock.calls[0][0].receivers[0].audyssey).toBe(true);

            const off = stored();
            off.receivers[0].audyssey = false;
            const quiet = setup({ settings: off });
            await save(quiet, { ...getLayout(quiet).values, transport: "http", dynamicVolume: "LIT" });
            const [next] = quiet.options.save.mock.calls[0];
            expect(next.receivers[0].audyssey).toBe(false);
            // The explicit edit is stored for later; multEQ and untouched keys are kept; nothing is applied.
            expect(next.receivers[0].zones[0].profile).toEqual({ ...stored().receivers[0].zones[0].profile, dynamicVolume: "LIT" });
        });

        const bare = (zone = {}, receiver = {}) => ({
            version: 1,
            receivers: [{ id: "a", host: "a.local", transport: "telnet", ...receiver, zones: [{ zone: "main", name: "A", ...zone }] }],
        });
        const lastSaved = (env) => env.options.save.mock.calls.at(-1)[0].receivers[0];

        test("explicit edits while disabled are stored without enabling Audyssey", async () => {
            const env = setup({ settings: bare() });
            await save(env, { ...getLayout(env).values, dynamicEQ: true });
            expect(lastSaved(env).zones[0].profile).toEqual({ dynamicEQ: true });
            expect(lastSaved(env).audyssey).toBe(false); // explicit, so the receiver is not treated as Audyssey-managed

            // Already disabled with a partial profile: further edits merge, multEQ is preserved.
            const partial = setup({ settings: bare({ profile: { dynamicEQ: true, multEQ: "FLAT" } }, { audyssey: false }) });
            await save(partial, { ...getLayout(partial).values, referenceLevel: 10 });
            expect(lastSaved(partial).zones[0].profile).toEqual({ dynamicEQ: true, multEQ: "FLAT", referenceLevel: 10 });
            expect(lastSaved(partial).audyssey).toBe(false);
        });

        test("untouched disabled saves create no profile and no audyssey key", async () => {
            const env = setup({ settings: bare() });
            await save(env, { ...getLayout(env).values, audyssey: false, name: "Renamed" });
            expect(lastSaved(env)).toEqual({ id: "a", host: "a.local", transport: "telnet", zones: [{ zone: "main", name: "Renamed" }] });
        });

        test("unrelated saves leave partial profiles and multEQ exactly as stored", async () => {
            const profile = { dynamicEQ: true, multEQ: "BYP.LR" };
            for (const audyssey of [true, false]) {
                const env = setup({ settings: bare({ profile }, { audyssey }) });
                await save(env, { ...getLayout(env).values, name: "Renamed" });
                expect(lastSaved(env).zones[0].profile).toEqual(profile);
                expect(lastSaved(env).audyssey).toBe(audyssey);
            }
        });

        test("disabling keeps the profile and clears the managed flag", async () => {
            const env = setup({ settings: bare({ profile: { dynamicVolume: "MED", multEQ: "FLAT" } }, { audyssey: true }) });
            await save(env, { ...getLayout(env).values, audyssey: false });
            expect(lastSaved(env).audyssey).toBe(false);
            expect(lastSaved(env).zones[0].profile).toEqual({ dynamicVolume: "MED", multEQ: "FLAT" });
        });

        test("explicit enabling on an empty config stores the defaults and keeps a custom cap", async () => {
            const env = setup({ settings: bare({ maxDb: -15 }) });
            await save(env, { ...getLayout(env).values, audyssey: true });
            expect(lastSaved(env).audyssey).toBe(true);
            expect(lastSaved(env).zones[0]).toEqual({
                zone: "main",
                name: "A",
                maxDb: -15,
                profile: { dynamicEQ: false, dynamicVolume: "OFF", referenceLevel: 0 },
            });

            // Enabling over a partial profile fills the gaps and keeps multEQ.
            const partial = setup({ settings: bare({ profile: { dynamicVolume: "HEV", multEQ: "FLAT" } }) });
            await save(partial, { ...getLayout(partial).values, audyssey: true, referenceLevel: 15 });
            expect(lastSaved(partial).zones[0].profile).toEqual({
                dynamicEQ: false,
                dynamicVolume: "HEV",
                referenceLevel: 15,
                multEQ: "FLAT",
            });
        });

        test("values are validated on both transports", async () => {
            for (const transport of ["telnet", "http"]) {
                const env = setup();
                const [name, body] = await save(env, firstForm({ transport, dynamicVolume: "ULTRA" }), true);
                expect([transport, name]).toEqual([transport, "NotValid"]);
                expect(field(body.settings, "dynamicVolume").error).toBe(copy.invalid);
                const [bad] = await save(env, firstForm({ transport, referenceLevel: 7 }), true);
                expect(bad).toBe("NotValid");
            }
        });
    });

    test("power off behaviour keeps the same boolean setting", async () => {
        const env = setup({ settings: stored() });
        expect(field(getLayout(env), "both")).toMatchObject({ title: copy.both });
        await save(env, { ...getLayout(env).values, both: true });
        expect(env.options.save.mock.calls[0][0].receivers[0].zones[0].powerOffBoth).toBe(true);
    });

    test("unreadable settings degrade to an invalid form and are never saved over", async () => {
        const env = setup({ settings: stored() });
        env.failSettings = true;
        const layout = getLayout(env);
        expect(layout.has_error).toBe(true);
        const [name, body] = await save(env, firstForm());
        expect(name).toBe("NotValid");
        expect(body.settings.has_error).toBe(true);
        expect(env.options.save).not.toHaveBeenCalled();
    });

    test("volume range accepted by the form matches the settings schema (-79.5..0 in 0.5 steps)", async () => {
        const env = setup();
        for (const ok of ["-79.5", "-40", "0", -12.5]) {
            const [name] = await save(env, firstForm({ maxVolumeMode: "custom", maximum: ok }), true);
            expect([ok, name]).toEqual([ok, "Success"]);
        }
        for (const bad of ["", "-80", "0.5", "18", "-1.25"]) {
            const [name] = await save(env, firstForm({ maxVolumeMode: "custom", maximum: bad }), true);
            expect([bad, name]).toEqual([bad, "NotValid"]);
        }
    });
});
