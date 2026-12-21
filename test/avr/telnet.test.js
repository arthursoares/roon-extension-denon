"use strict";

const { createServer } = require("node:net");
const { TelnetTransport } = require("../../dist/telnet");
const { startSimulator } = require("../../dist/simulator");

const config = (port, extra) => ({
    id: "loopback", host: "127.0.0.1", port, transport: "telnet",
    zones: [{ zone: "main", name: "Main" }, { zone: "zone2", name: "Zone 2" }],
    ...extra,
});

async function scripted(onCommand, onConnect = () => {}) {
    const sockets = new Set();
    const commands = [];
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.setEncoding("latin1");
        socket.setNoDelay(true);
        socket.on("error", () => {});
        socket.once("close", () => sockets.delete(socket));
        let frame = "";
        socket.on("data", (chunk) => {
            frame += chunk;
            let end;
            while ((end = frame.indexOf("\r")) !== -1) {
                const command = frame.slice(0, end);
                frame = frame.slice(end + 1);
                commands.push(command);
                onCommand(command, socket);
            }
        });
        onConnect(socket);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
        port: server.address().port,
        commands,
        close: () => new Promise((resolve) => {
            server.close(resolve);
            for (const socket of sockets) socket.destroy();
        }),
    };
}

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

describe("native Denon Telnet transport", () => {
    let endpoint;
    let transport;

    afterEach(async () => {
        transport?.close();
        await endpoint?.close();
        transport = undefined;
        endpoint = undefined;
    });

    test("opens and reads without writes, then controls supported fields independently by zone", async () => {
        endpoint = await startSimulator();
        transport = new TelnetTransport(config(endpoint.port, { audyssey: true, inputs: ["TV", "CD"] }), 100);
        await transport.open(jest.fn(), jest.fn());
        expect(endpoint.commands).toEqual([]);
        expect(transport.capabilities("main")).toEqual({ volume: true, audyssey: true, inputs: ["TV", "CD"] });
        expect(transport.capabilities("zone2")).toEqual({ volume: false, audyssey: false });
        await expect(transport.read("main")).resolves.toEqual({
            power: false, input: "TV", volumeDb: -40, maxDb: 18, muted: false,
        });
        await expect(transport.read("zone2")).resolves.toEqual({ power: false });
        expect(endpoint.commands).toEqual(["ZM?", "SI?", "MV?", "MU?", "Z2?"]);
        await expect(transport.write("main", { key: "dynamicEQ", value: true })).rejects.toThrow("powered-on");
        await expect(transport.write("zone2", { key: "volumeDb", value: -20 })).rejects.toThrow("power only");
        await expect(transport.write("main", { key: "input", value: "TV\rZMON" })).rejects.toThrow("Invalid");
        await expect(transport.write("main", { key: "volumeDb", value: Infinity })).rejects.toThrow("Invalid");
        expect(endpoint.commands).toHaveLength(5);

        await expect(transport.write("zone2", { key: "power", value: true })).resolves.toEqual({ power: true });
        await expect(transport.write("main", { key: "power", value: true })).resolves.toEqual({ power: true });
        await expect(transport.write("main", { key: "input", value: "cd" })).resolves.toEqual({ input: "CD" });
        await expect(transport.write("main", { key: "volumeDb", value: -25.4 })).resolves.toEqual({ volumeDb: -25.5 });
        await expect(transport.write("main", { key: "muted", value: true })).resolves.toEqual({ muted: true });
        await expect(transport.write("main", { key: "dynamicEQ", value: true })).resolves.toEqual({ dynamicEQ: true });
        await expect(transport.write("main", { key: "dynamicVolume", value: "MED" })).resolves.toEqual({ dynamicVolume: "MED" });
        await expect(transport.write("main", { key: "referenceLevel", value: 10 })).resolves.toEqual({ referenceLevel: 10 });
        await expect(transport.write("main", { key: "multEQ", value: "BYP.LR" })).resolves.toEqual({ multEQ: "BYP.LR" });
        expect(endpoint.commands.slice(5)).toEqual([
            "Z2ON", "ZMON", "SICD", "MV545", "MUON", "PSDYNEQ ON", "PSDYNVOL MED", "PSREFLEV 10", "PSMULTEQ BYP.LR",
        ]);
        await expect(transport.read("main")).resolves.toEqual({
            power: true, input: "CD", volumeDb: -25.5, maxDb: 18, muted: true,
            dynamicEQ: true, dynamicVolume: "MED", referenceLevel: 10, multEQ: "BYP.LR",
        });
        await expect(transport.write("main", { key: "power", value: false })).resolves.toEqual({ power: false });
        await expect(transport.read("zone2")).resolves.toEqual({ power: true });
    });

    test("uses a single readback for silent same-value writes and rejects a silent ignored input", async () => {
        endpoint = await startSimulator();
        transport = new TelnetTransport(config(endpoint.port), 50);
        await transport.open(jest.fn(), jest.fn());
        await expect(transport.write("main", { key: "input", value: "TV" })).resolves.toEqual({ input: "TV" });
        await expect(transport.write("main", { key: "input", value: "NOTAVAILABLE" })).rejects.toThrow("did not confirm");
        expect(endpoint.commands).toEqual(["SITV", "SI?", "SINOTAVAILABLE", "SI?"]);
    });

    test("handles CR fragmentation, CRLF and combined frames without mistaking max or wrong zone for replies", async () => {
        const partial = deferred();
        const update = jest.fn((zone, state) => {
            if (zone === "zone2" && state.power) partial.resolve();
        });
        let peer;
        endpoint = await scripted((command, socket) => {
            const replies = { "SI?": "SITV\r", "MV?": "MVMAX 975\rMV650\r", "MU?": "MUOFF\r" };
            if (command === "ZM?") socket.write("Z2ON\r\nZM");
            else socket.write(replies[command]);
        }, (socket) => { peer = socket; });
        transport = new TelnetTransport(config(endpoint.port), 250);
        await transport.open(update, jest.fn());
        const reading = transport.read("main");
        await partial.promise;
        expect(endpoint.commands).toEqual(["ZM?"]);
        peer.write("ON\r");
        await expect(reading).resolves.toEqual({
            power: true, input: "TV", volumeDb: -15, maxDb: 17.5, muted: false,
        });
        expect(update.mock.calls).toEqual([["zone2", { power: true }], ["main", { maxDb: 17.5 }]]);
    });

    test("a missing MVMAX on the next read does not repeat the previous positive limit", async () => {
        let reportMax = true;
        endpoint = await scripted((command, socket) => {
            const replies = {
                "ZM?": "ZMON\r", "SI?": "SITV\r", "MU?": "MUOFF\r",
                "MV?": reportMax ? "MV40\rMVMAX 90\r" : "MV40\r",
            };
            socket.write(replies[command]);
        });
        transport = new TelnetTransport(config(endpoint.port), 250);
        await transport.open(jest.fn(), jest.fn());
        expect((await transport.read("main")).maxDb).toBe(10);
        reportMax = false;
        expect(await transport.read("main")).not.toHaveProperty("maxDb");
    });

    test("short-lived profile sessions close on an ambiguous write without a recovery query", async () => {
        endpoint = await scripted((command, socket) => {
            const replies = {
                "ZM?": "ZMON\r", "SI?": "SITV\r", "MV?": "MV40\r", "MU?": "MUOFF\r",
                "PSDYNEQ ?": "PSDYNEQ OFF\r", "PSREFLEV ?": "PSREFLEV 05\r",
                "PSDYNVOL ?": "PSDYNVOL OFF\r", "PSMULTEQ ?": "PSMULTEQ FLAT\r",
            };
            if (replies[command]) socket.write(replies[command]);
        });
        const lost = jest.fn();
        transport = new TelnetTransport(config(endpoint.port, {audyssey:true}), 100, "abort");
        await transport.open(jest.fn(), lost);
        await transport.read("main");
        const mark = endpoint.commands.length;
        await expect(transport.write("main", {key:"dynamicEQ", value:true})).rejects.toThrow("timed out");
        await expect(transport.write("main", {key:"referenceLevel", value:10})).rejects.toThrow("not connected");
        expect(endpoint.commands.slice(mark)).toEqual(["PSDYNEQ ON"]);
        expect(lost).toHaveBeenCalledTimes(1);
    });

    test("does not satisfy a query with a stale frame that started before the command", async () => {
        const initialPush = deferred();
        endpoint = await scripted((command, socket) => {
            const replies = { "ZM?": "ON\rZMOFF\r", "SI?": "SITV\r", "MV?": "MV40\r", "MU?": "MUOFF\r" };
            socket.write(replies[command]);
        }, (socket) => socket.write("Z2ON\rZM"));
        transport = new TelnetTransport(config(endpoint.port, { audyssey: true }), 250);
        await transport.open((zone, state) => {
            if (zone === "zone2" && state.power) initialPush.resolve();
        }, jest.fn());
        await initialPush.promise;
        await expect(transport.read("main")).resolves.toMatchObject({ power: false });
        expect(endpoint.commands).toEqual(["ZM?", "SI?", "MV?", "MU?"]);
    });

    test("does not accept an unrelated push or wrong same-field value as write confirmation", async () => {
        endpoint = await scripted((command, socket) => {
            if (command === "SICD") socket.write("Z2ON\rSITV\r");
            if (command === "SI?") socket.write("SITV\r");
        });
        const update = jest.fn();
        transport = new TelnetTransport(config(endpoint.port), 50);
        await transport.open(update, jest.fn());
        await expect(transport.write("main", { key: "input", value: "CD" })).rejects.toThrow("did not confirm");
        expect(update).toHaveBeenCalledWith("zone2", { power: true });
        expect(endpoint.commands).toEqual(["SICD", "SI?"]);
    });

    test("a dropped write and readback invalidate the socket without retrying the mutation", async () => {
        endpoint = await scripted(() => {});
        const lost = jest.fn();
        transport = new TelnetTransport(config(endpoint.port), 50);
        await transport.open(jest.fn(), lost);
        const pending = transport.write("main", { key: "muted", value: true });
        await expect(transport.read("zone2")).rejects.toThrow("in progress");
        await expect(pending).rejects.toThrow("timed out waiting for MU?");
        expect(endpoint.commands).toEqual(["MUON", "MU?"]);
        expect(lost).toHaveBeenCalledTimes(1);
        await expect(transport.read("main")).rejects.toThrow("not connected");
    });

    test("disconnect cancels a pending command and the same transport can reopen", async () => {
        let peer;
        let drop = true;
        endpoint = await scripted((command, socket) => {
            if (drop) peer.destroy();
            else if (command === "Z2?") socket.write("Z2OFF\r");
        }, (socket) => { peer = socket; });
        const lost = jest.fn();
        transport = new TelnetTransport(config(endpoint.port), 2000);
        await transport.open(jest.fn(), lost);
        await expect(transport.write("main", { key: "power", value: true })).rejects.toThrow("closed");
        expect(lost).toHaveBeenCalledTimes(1);
        drop = false;
        await transport.open(jest.fn(), lost);
        await expect(transport.read("zone2")).resolves.toEqual({ power: false });
        expect(endpoint.commands).toEqual(["ZMON", "Z2?"]);
    });

    test("an intentional close cancels pending work without reporting lost", async () => {
        const sent = deferred();
        endpoint = await scripted(() => sent.resolve());
        const lost = jest.fn();
        transport = new TelnetTransport(config(endpoint.port), 2000);
        await transport.open(jest.fn(), lost);
        const pending = expect(transport.read("zone2")).rejects.toThrow("closed");
        await sent.promise;
        transport.close();
        await pending;
        expect(lost).not.toHaveBeenCalled();
    });

    test("an unanswered optional query keeps core reads usable and discards its late reply", async () => {
        endpoint = await scripted((command, socket) => {
            const replies = {
                "ZM?": "ZMON\r", "SI?": "SITV\r", "MV?": "MV40\r", "MU?": "MUOFF\r",
                "PSDYNEQ ?": "PSDYNEQ ON\r", "PSREFLEV ?": "PSDYNVOL MED\rPSREFLEV 05\r",
                "PSMULTEQ ?": "PSMULTEQ FLAT\r",
            };
            if (replies[command]) socket.write(replies[command]);
        });
        const update = jest.fn();
        const lost = jest.fn();
        transport = new TelnetTransport(config(endpoint.port, { audyssey: true }), 75);
        await transport.open(update, lost);
        const expected = {
            power: true, input: "TV", volumeDb: -40, muted: false,
            dynamicEQ: true, referenceLevel: 5, multEQ: "FLAT",
        };
        await expect(transport.read("main")).resolves.toEqual(expected);
        await expect(transport.read("main")).resolves.toEqual(expected);
        await expect(transport.write("main", { key: "dynamicVolume", value: "MED" })).rejects.toThrow("did not respond");
        expect(endpoint.commands.filter((command) => command.startsWith("PSDYNVOL"))).toEqual(["PSDYNVOL ?"]);
        expect(lost).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
    });
});
