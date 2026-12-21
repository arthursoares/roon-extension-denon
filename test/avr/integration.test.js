"use strict";
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { startSimulator } = require("../../dist/simulator");
const { TelnetTransport } = require("../../dist/telnet");
const { receiver } = require("./http-fixture");
const { createController } = require("../../dist/main");
const { startRoon } = require("../../dist/roon");
const { Storage } = require("../../dist/storage");
const { run } = require("../../dist/runtime");
const { candidate } = require("../../dist/discovery");
const { validate } = require("../../dist/settings");
const RoonApi = require("node-roon-api");

// Use the pinned Roon service implementations, replacing only network discovery.
function offlineSdk(capture) {
    return {
        RoonApi: class extends RoonApi {
            constructor(opts) {
                super(opts);
                this.start_discovery = () => capture(this);
            }
        },
        Settings: require("node-roon-api-settings"),
        Status: require("node-roon-api-status"),
        VolumeControl: require("node-roon-api-volume-control"),
        SourceControl: require("node-roon-api-source-control"),
    };
}
async function until(predicate) {
    for (let i = 0; i < 200; i++) {
        if (predicate()) return;
        await delay(10);
    }
    throw new Error("Missing expected state");
}

test("SDK → controller → TCP: capped volume, distinct zones, read-only re-pair and stable restart", async () => {
    const sim = await startSimulator();
    const dir = fs.mkdtempSync(join(tmpdir(), "roon-avr-"));
    const storage = new Storage(dir);
    const settings = validate(require("../../settings.example.json"));
    settings.receivers = [{...settings.receivers[0], host: "127.0.0.1", port: sim.port}];
    storage.save(settings);
    let sdk, app;
    function start() {
        app = run(storage, createController, options => startRoon(options, offlineSdk(raw => { sdk = raw; })));
    }
    function call(service, method, body = {}) {
        return new Promise(resolve => {
            sdk._service_request_handlers[`com.roonlabs.${service}:1`]({
                msg: {name: method}, body, send_complete: (name, data) => resolve({name, data}),
            });
        });
    }
    const paired = {core_id: "fixture"};
    const ready = () => app.report().receivers[0].zones.every(z => z.status === "ready");
    const controls = async service => (await call(service, "get_all")).data.controls;
    try {
        start();
        expect(sdk.extension_reginfo.extension_id).toBe("io.github.arthursoares.roon-extension-denon-marantz");
        expect(sdk.extension_reginfo.publisher).toBe("Arthur Soares");
        expect(sim.commands).toEqual([]);
        sdk.pairing_service_1.found_core(paired);
        await until(ready);
        expect(sim.commands.every(command => command.endsWith("?"))).toBe(true);
        const source = await controls("sourcecontrol");
        expect(new Set(source.map(s => s.control_key)).size).toBe(2);
        const control_key = source.find(c => c.display_name === "Lounge").control_key;
        expect(await call("sourcecontrol", "convenience_switch", {control_key})).toMatchObject({name:"Success"});
        expect(sim.commands).toEqual(expect.arrayContaining(["ZMON", "SIMPLAY", "PSDYNEQ ON", "PSREFLEV 5"]));
        const volume = (await controls("volumecontrol"))[0];
        expect(volume.volume_max).toBe(-15);
        const request = {control_key: volume.control_key, mode:"absolute", value: 10};
        expect(await call("volumecontrol", "set_volume", request)).toMatchObject({name:"Success"});
        expect(sim.commands).toContain("MV65");
        expect((await controls("volumecontrol"))[0].volume_value).toBe(-15);
        sdk.pairing_service_1.lost_core(paired);
        expect(await call("volumecontrol", "set_volume", request)).toMatchObject({name:"Failed"});
        const mark = sim.commands.length;
        for (let pass = 0; pass < 3; pass++) {
            sdk.pairing_service_1.found_core(paired);
            await until(ready);
            sdk.pairing_service_1.lost_core(paired);
        }
        app.stop();
        expect(() => storage.status()).toThrow();
        start();
        sdk.pairing_service_1.found_core(paired);
        await until(ready);
        expect(storage.loadState().paired_core_id).toBe("fixture");
        expect((await controls("volumecontrol"))[0].control_key).toBe(volume.control_key);
        expect(sim.commands.slice(mark).every(command => command.endsWith("?"))).toBe(true);
    } finally {
        app?.stop();
        await sim.close();
        fs.rmSync(dir, {recursive:true, force:true});
    }
}, 15000);

test("SDK settings round-trip preserves HTTP zone bindings and advertises the chosen limit", async () => {
    const http = await receiver();
    http.state.main.maxDb = 12;
    const dir = fs.mkdtempSync(join(tmpdir(), "roon-avr-"));
    const storage = new Storage(dir);
    const main = {zone: "main", name: "Main", input: "MPLAY", maxDb: -15};
    const second = {zone: "zone2", name: "Patio"};
    storage.save({version: 1, receivers: [{
        id: "denon", host: "127.0.0.1", port: http.port, transport: "http", zones: [main, second],
    }]});
    let sdk;
    const app = run(storage, createController, options => startRoon(options, offlineSdk(raw => { sdk = raw; })));
    function call(service, method, body = {}) {
        return new Promise(resolve => {
            sdk._service_request_handlers[`com.roonlabs.${service}:1`]({
                msg: {name: method}, body, send_complete: (name, data) => resolve({name, data}),
            });
        });
    }
    const save = (values, dry = false) => call("settings", "save_settings", {is_dry_run: dry, settings: {values}});
    const ready = () => app.report().receivers[0].zones.every(z => z.status === "ready");
    const volume = async () => (await call("volumecontrol", "get_all")).data.controls[0];
    try {
        sdk.pairing_service_1.found_core({core_id: "fixture"});
        await until(ready);
        const before = await volume();
        const {values} = (await call("settings", "get_settings")).data.settings;
        expect(values).toMatchObject({input: "MPLAY", maxVolumeMode: "custom", maximum: "-15", audyssey: false});
        const switched = await save({...values, zone: "zone2"}, true);
        expect(switched.data.settings.values.name).toBe("Patio");
        expect((await save({...switched.data.settings.values, both: true})).name).toBe("Success");
        await until(ready);
        expect(storage.load().receivers[0].zones).toEqual([main, {...second, powerOffBoth: true}]);
        expect(await volume()).toMatchObject({control_key: before.control_key, volume_max: -15});
        expect((await save({...values, maxVolumeMode: "dynamic", audyssey: true, dynamicEQ: true})).name).toBe("Success");
        await until(ready);
        expect(await volume()).toMatchObject({control_key: before.control_key, volume_max: 12});
        expect(storage.load().receivers[0]).toMatchObject({audyssey: true, transport: "http"});
        expect(http.commands).toEqual([]);
    } finally {
        app.stop();
        await http.close();
        fs.rmSync(dir, {recursive:true, force:true});
    }
});

test("validated dry runs and write failures leave active controllers untouched", () => {
    let options;
    const store = {
        load: () => validate(require("../../settings.example.json")), loadState: () => ({}),
        save: jest.fn(), heartbeat: jest.fn(),
    };
    const create = config => ({
        config, snapshot: () => ({}), start: jest.fn(), stop: jest.fn(),
    });
    const app = run(store, create, opts => {
        options = opts;
        return {refresh: jest.fn(), stop: jest.fn()};
    });
    try {
        const old = options.controllers()[0];
        const other = options.controllers()[1];
        options.paired(true);
        const next = options.settings();
        next.receivers[0].host = "new.local";
        options.save(next, true);
        expect(store.save).not.toHaveBeenCalled();
        store.save.mockImplementationOnce(() => { throw new Error("disk full"); });
        expect(() => options.save(next, false)).toThrow("disk full");
        expect(old.stop).not.toHaveBeenCalled();
        expect(options.settings().receivers[0].host).not.toBe("new.local");
        options.save(next, false);
        expect(old.stop).toHaveBeenCalledTimes(1);
        expect(options.controllers()[0].start).toHaveBeenCalledTimes(1);
        expect(options.controllers()[1]).toBe(other);
        expect(other.stop).not.toHaveBeenCalled();
        expect(other.start).toHaveBeenCalledTimes(1);
        const current = options.controllers()[0];
        options.save(options.settings(), false);
        expect(options.controllers()[0]).toBe(current);
        expect(current.stop).not.toHaveBeenCalled();
    } finally {
        app.stop();
    }
});

test("discovery attributes candidates to senders, never third-party locations", () => {
    const packet = "HTTP/1.1 200 OK\r\nSERVER: Denon AVR\r\nLOCATION: http://another.local/info\r\n";
    expect(candidate(packet,"192.0.2.1")).toEqual({host:"192.0.2.1", brand:"denon"});
    expect(candidate(packet.replace("Denon", "other"), "192.0.2.1")).toBeUndefined();
});

test("HTTP and Telnet run independently and preserve an already-playing TV", async () => {
    const http = await receiver();
    const tcp = await startSimulator();
    const config = validate(require("../../settings.example.json"));
    const lounge = createController({...config.receivers[0], host:"127.0.0.1", port:tcp.port});
    const office = createController({
        ...config.receivers[1], host:"127.0.0.1", port:http.port,
        zones: [{...config.receivers[1].zones[0], restore:true}],
    });
    try {
        lounge.start();
        office.start();
        await until(() => [lounge, office].every(c => c.snapshot("main").status === "ready"));
        await Promise.all([lounge.activate("zone2"), office.activate("main")]);
        expect(lounge.snapshot("main").power).toBe(false);
        expect(lounge.snapshot("zone2").power).toBe(true);
        expect(office.snapshot("main").input).toBe("CD");
        await Promise.all([lounge.standby("zone2"), office.standby("main")]);
        expect(http.state.main).toMatchObject({power:true, input:"TV"});
        expect(http.commands).toEqual(["SICD", "SITV"]);
        expect(tcp.commands.filter(command => !command.endsWith("?"))).toEqual(["Z2ON", "Z2OFF"]);
        await office.activate("main");
        http.state.main.input = "GAME";
        await office.standby("main");
        expect(http.state.main).toMatchObject({power:true, input:"GAME"});
        expect(http.commands).toEqual(["SICD", "SITV", "SICD"]);
    } finally {
        lounge.stop();
        office.stop();
        await Promise.all([tcp.close(), http.close()]);
    }
});

test("HTTP partial status must not trigger power commands", async () => {
    const http = await receiver();
    const office = createController({
        id: "office", host: "127.0.0.1", port: http.port, transport: "http",
        zones: [{name:"Office", zone:"main", input:"CD"}],
    });
    try {
        office.start();
        await until(() => office.snapshot("main").status === "ready");
        http.before = (path, req, res) => {
            if (!path.includes("StatusLite")) return false;
            res.end("<item><MasterVolume><value>-35</value></MasterVolume></item>");
            return true;
        };
        await expect(office.activate("main")).rejects.toThrow();
        await expect(office.standby("main")).rejects.toThrow();
        expect(http.commands).toEqual([]);
    } finally {
        office.stop();
        await http.close();
    }
}, 12000);

test("a profile-only activation never restores settings on the user's new input", async () => {
    const sim = await startSimulator();
    const config = {
        id:"lounge", host:"127.0.0.1", port:sim.port, transport:"telnet", audyssey:true,
        zones:[{name:"Lounge", zone:"main", input:"TV", restore:true, profile:{dynamicEQ:true}}],
    };
    const controller = createController(config);
    // A second simulator client plays the role of the physical remote.
    const remote = new TelnetTransport(config);
    try {
        await remote.open(() => {}, () => {});
        await remote.write("main", {key:"power", value:true});
        controller.start();
        await until(() => controller.snapshot("main").status === "ready");
        await controller.activate("main");
        expect(sim.commands).toContain("PSDYNEQ ON");
        await remote.write("main", {key:"input", value:"GAME"});
        const mark = sim.commands.length;
        await controller.standby("main");
        expect(sim.commands.slice(mark).filter(command => !command.endsWith("?"))).toEqual([]);
    } finally {
        controller.stop();
        remote.close();
        await sim.close();
    }
});
