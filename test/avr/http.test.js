"use strict";

const { HttpTransport } = require("../../dist/http");
const { receiver, main, zone2, direct, device, deviceRoot } = require("./http-fixture");

const inputList = "<InputFuncList><value>TV</value><value>BD</value><value>SAT/CBL</value></InputFuncList>" +
    "<SourceDelete><value>USE</value><value>DEL</value><value>USE</value></SourceDelete>";
const power = value => ({ key: "power", value });
const input = value => ({ key: "input", value });
const volume = value => ({ key: "volumeDb", value });
const muted = value => ({ key: "muted", value });

let sim;
let transports;

beforeEach(async () => {
    sim = await receiver();
    transports = [];
});

afterEach(async () => {
    for (const transport of transports) transport.close();
    await sim.close();
});

function create(config = {}, timeoutMs = 1000) {
    const transport = new HttpTransport({
        id: "sim", transport: "http", host: "127.0.0.1", port: sim.port,
        zones: [{ zone: "main", name: "Main" }, { zone: "zone2", name: "Zone 2" }],
        ...config,
    }, timeoutMs);
    transports.push(transport);
    return transport;
}

test("reads nested Lite status for both zones and discovers raw enabled inputs and model", async () => {
    sim.sourceXml = inputList;
    const http = create({ audyssey: true });
    const update = jest.fn();
    const lost = jest.fn();
    await http.open(update, lost);
    expect(sim.urls).toEqual([main, zone2, device, deviceRoot]);
    expect(update.mock.calls).toEqual([
        ["main", { power: true, input: "TV", volumeDb: -21, maxDb: 0, muted: false }],
        ["zone2", { power: false, input: "SOURCE", volumeDb: -28.5, muted: false }],
    ]);
    expect(http.capabilities("main")).toEqual({
        model: "AVR-X2600H", inputs: ["TV", "SAT/CBL"], volume: true, audyssey: false,
    });
    expect(http.capabilities("zone2")).toEqual({
        model: "AVR-X2600H", inputs: [], volume: false, audyssey: false,
    });
    sim.state.main.power = false;
    expect(await http.read("main")).toMatchObject({ power: false, volumeDb: -21 });
    expect(await http.read("zone2")).toMatchObject({ power: false, volumeDb: -28.5 });
    expect(update).toHaveBeenCalledTimes(2);
    expect(lost).not.toHaveBeenCalled();
});

test("sends one safe command per change and polls status through stale readbacks", async () => {
    sim.sourceXml = inputList;
    const http = create();
    await http.open(() => {}, () => {});
    for (const [zone, change, endpoint, cmd] of [
        ["main", volume(-21.5), main, "MV585"],
        ["main", volume(-79.5), main, "MV005"],
        ["main", volume(-21), main, "MV59"],
        ["main", muted(true), main, "MUON"],
        ["main", muted(false), main, "MUOFF"],
        ["main", input("SAT/CBL"), main, "SISAT/CBL"],
        ["main", power(false), main, "ZMOFF"],
        ["main", power(true), main, "ZMON"],
        ["zone2", power(true), zone2, "Z2ON"],
        ["zone2", power(false), zone2, "Z2OFF"],
    ]) {
        const offset = sim.urls.length;
        expect(await http.write(zone, change)).toMatchObject({ [change.key]: change.value });
        expect(sim.urls.slice(offset)).toEqual([`${direct}?${encodeURIComponent(cmd)}`, endpoint, endpoint]);
    }
    expect(sim.commands).toEqual([
        "MV585", "MV005", "MV59", "MUON", "MUOFF", "SISAT/CBL", "ZMOFF", "ZMON", "Z2ON", "Z2OFF",
    ]);
});

test("a silent 200 never confirms or repeats a mutation", async () => {
    sim.ignored.add("SIMPLAY");
    const http = create({ inputs: ["MPLAY"] }, 380);
    await http.open(() => {}, () => {});
    const offset = sim.urls.length;
    await expect(http.write("main", input("MPLAY"))).rejects.toThrow("did not confirm input");
    expect(sim.commands).toEqual(["SIMPLAY"]);
    expect(sim.urls.slice(offset + 1).filter(url => url === main).length).toBeGreaterThanOrEqual(2);
    expect((await http.read("main")).input).toBe("TV");
});

test("without discovery trusts the configured target and can restore previous observed input", async () => {
    const http = create({ zones: [{ zone: "main", name: "Main", input: "MPLAY" }] });
    await http.open(() => {}, () => {});
    expect(http.capabilities("main").inputs).toEqual(["TV", "MPLAY"]);
    await expect(http.write("main", input("BD"))).rejects.toThrow("Unsupported receiver input");
    await expect(http.write("main", input("MPLAY"))).resolves.toMatchObject({ input: "MPLAY" });
    await expect(http.write("main", input("TV"))).resolves.toMatchObject({ input: "TV" });
    expect(sim.commands).toEqual(["SIMPLAY", "SITV"]);
});

test("respects configured inputs, known disabled inputs and unsupported writes before network I/O", async () => {
    sim.sourceXml = inputList;
    const http = create({
        inputs: ["BD", "SAT/CBL"],
        zones: [{ zone: "main", name: "Main", maxDb: -10 }, { zone: "zone2", name: "Zone 2" }],
    });
    await http.open(() => {}, () => {});
    expect(http.capabilities("main").inputs).toEqual(["SAT/CBL"]);
    const offset = sim.urls.length;
    for (const change of [input("BD"), input("TV"), input("TV&ZMON"), input("tv")]) {
        await expect(http.write("main", change)).rejects.toThrow("Unsupported receiver input");
    }
    for (const db of [NaN, Infinity, -80.5, -12.25, -9.5, null, "-21"]) {
        await expect(http.write("main", volume(db))).rejects.toThrow("within range in half-dB steps");
    }
    for (const change of [volume(-30), input("SAT/CBL"), muted(true), { key: "dynamicEQ", value: true }]) {
        await expect(http.write("zone2", change)).rejects.toThrow("does not support");
    }
    await expect(http.write("main", { key: "dynamicVolume", value: "OFF" })).rejects.toThrow("does not support");
    expect(sim.urls.slice(offset)).toEqual([]);
    expect(sim.commands).toEqual([]);
    const none = create({ inputs: [] });
    await none.open(() => {}, () => {});
    expect(none.capabilities("main").inputs).toEqual([]);
    await expect(none.write("main", input("SAT/CBL"))).rejects.toThrow("Unsupported receiver input");
});

test("optional metadata can supply source codes, and unsupported endpoints do not disable a good zone", async () => {
    sim.deviceXml = `<Device_Info><ModelName><value>AVR-X2600H</value></ModelName>${inputList}</Device_Info>`;
    sim.before = (path, req, res) => {
        if (path !== zone2) return false;
        res.writeHead(403).end();
        return true;
    };
    const http = create();
    const update = jest.fn();
    await http.open(update, () => {});
    expect(http.capabilities("main").inputs).toEqual(["TV", "SAT/CBL"]);
    expect(update).toHaveBeenCalledTimes(1);
    await expect(http.read("zone2")).rejects.toThrow("HTTP status 403");
    sim.before = (path, req, res) => {
        if (path !== deviceRoot) return false;
        res.writeHead(404).end();
        return true;
    };
    await http.open(update, () => {});
    expect(http.capabilities("main").model).toBeUndefined();
    expect(await http.read("main")).toMatchObject({ input: "TV" });
});

test("rejects malformed, irrelevant, and DTD-bearing status XML rather than fabricating state", async () => {
    const http = create();
    await http.open(() => {}, () => {});
    for (const body of [
        "<item><Power><value>ON</value></item>",
        "<html><Power>ON</Power></html>",
        "<item><Power><value>unknown</value></Power><MasterVolume><value>81.5</value></MasterVolume></item>",
        '<!DOCTYPE item [<!ENTITY x "ON">]><item><Power><value>&x;</value></Power></item>',
    ]) {
        sim.before = (path, req, res) => {
            if (path !== main) return false;
            res.end(body);
            return true;
        };
        await expect(http.read("main")).rejects.toThrow(/Invalid receiver|no recognized fields/);
    }
});

test("bounds declared and streamed response bodies and times out stalled bodies", async () => {
    const http = create({}, 300);
    await http.open(() => {}, () => {});
    sim.before = (path, req, res) => {
        res.writeHead(200, { "Content-Length": 200000 });
        res.flushHeaders();
        return true;
    };
    await expect(http.read("main")).rejects.toThrow("body exceeds size limit");
    sim.before = (path, req, res) => {
        res.write("x".repeat(140 * 1024));
        res.end();
        return true;
    };
    await expect(http.read("main")).rejects.toThrow("body exceeds size limit");
    sim.before = (path, req, res) => {
        res.write("<item>");
        return true;
    };
    await expect(http.read("main")).rejects.toMatchObject({ name: "TimeoutError" });
});

test("rejects read and mutation redirects without following or retrying them", async () => {
    const http = create();
    await http.open(() => {}, () => {});
    sim.before = (path, req, res) => {
        res.writeHead(302, { Location: `${direct}?ZMOFF` }).end();
        return true;
    };
    const offset = sim.urls.length;
    await expect(http.read("main")).rejects.toThrow();
    await expect(http.write("main", power(false))).rejects.toThrow();
    expect(sim.urls.slice(offset)).toEqual([main, `${direct}?ZMOFF`]);
    expect(sim.commands).toEqual(["ZMOFF"]);
});

test("never reissues a command on HTTP 421", async () => {
    const http = create();
    await http.open(() => {}, () => {});
    sim.before = (path, req, res) => {
        if (path !== direct) return false;
        res.writeHead(421).end();
        return true;
    };
    const offset = sim.urls.length;
    await expect(http.write("main", power(false))).rejects.toThrow("HTTP status 421");
    expect(sim.urls.slice(offset)).toEqual([`${direct}?ZMOFF`]);
    expect(sim.commands).toEqual(["ZMOFF"]);
});

test("aborts a stalled mutation response without sending a second command", async () => {
    const http = create({}, 300);
    await http.open(() => {}, () => {});
    sim.before = (path, req, res) => {
        if (path !== direct) return false;
        res.write("partial");
        return true;
    };
    const offset = sim.urls.length;
    await expect(http.write("main", power(false))).rejects.toMatchObject({
        name: "AbortError", cause: { name: "TimeoutError" },
    });
    expect(sim.urls.slice(offset)).toEqual([`${direct}?ZMOFF`]);
    expect(sim.commands).toEqual(["ZMOFF"]);
});

test("close aborts an in-flight write readback and prevents late requests until reopen", async () => {
    const http = create();
    await http.open(() => {}, () => {});
    let received;
    const readbackSent = new Promise(resolve => { received = resolve; });
    sim.before = (path, req, res) => {
        if (path !== main) return false;
        res.write("<item>");
        received();
        return true;
    };
    const writing = http.write("main", muted(true));
    const rejection = expect(writing).rejects.toThrow("did not confirm muted");
    await readbackSent;
    http.close();
    await rejection;
    await expect(http.read("main")).rejects.toThrow("transport is closed");
    expect(sim.commands).toEqual(["MUON"]);
    sim.before = undefined;
    await http.open(() => {}, () => {});
    await expect(http.read("main")).resolves.toMatchObject({ power: true });
});
