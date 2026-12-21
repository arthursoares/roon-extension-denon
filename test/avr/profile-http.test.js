"use strict";
const { receiver } = require("./http-fixture");
const { startSimulator } = require("../../dist/simulator");
const { TelnetTransport } = require("../../dist/telnet");
const { ProfileHttpTransport } = require("../../dist/profile-http");
const { ReceiverController } = require("../../dist/controller");
const { validate, fromLegacy } = require("../../dist/settings");
const { volumeLimit } = require("../../dist/volume-limit");

const config = {
    host: "127.0.0.1", id: "denon", transport: "http", audyssey: true,
    zones: [{ zone: "main", name: "Study", input: "TV", maxDb: -15, restore: true,
        profile: { dynamicEQ: true, dynamicVolume: "LIT", referenceLevel: 5 } }],
};

test.each([
    [{maxVolumeMode: "dynamic"}, 12, 12],
    [{maxVolumeMode: "dynamic"}, undefined, 0],
    [{maxVolumeMode: "fixed"}, 12, 0],
    [{maxVolumeMode: "fixed"}, -20, -20],
    [{maxDb: -15}, 12, -15],
    [{maxDb: -15}, -20, -20],
])("volume mode %j with hardware max %s limits to %s", (zone, hardware, expected) => {
    expect(volumeLimit(zone, hardware)).toBe(expected);
});

test.each(["dynamic", "fixed"])("imports %s and rejects ambiguous caps", maxVolumeMode => {
    const settings = fromLegacy({settings: {hostname: "avr", maxVolumeMode}});
    const main = settings.receivers[0].zones[0];
    expect(main.maxVolumeMode).toBe(maxVolumeMode);
    main.maxDb = -15;
    expect(() => validate(settings)).toThrow();
});

async function ready(controller) {
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("not ready")), 3000);
        const unsubscribe = controller.subscribe((_, state) => {
            if (state.status !== "ready") return;
            clearTimeout(timer);
            unsubscribe();
            resolve();
        });
        controller.start();
    });
}

test("HTTP controls never hold the Telnet connection outside a verified profile action", async () => {
    const http = await receiver();
    const tcp = await startSimulator();
    const settings = validate({version: 1, receivers:[{...config, port: http.port}]}).receivers[0];
    const telnet = () => new TelnetTransport({...settings, transport:"telnet", port:tcp.port}, 300);
    const remote = telnet();
    const links = [];
    const transport = new ProfileHttpTransport(settings, () => {
        const link = telnet();
        jest.spyOn(link, "close");
        links.push(link);
        return link;
    });
    const controller = new ReceiverController(settings, () => transport);
    try {
        await remote.open(() => {}, () => {});
        await remote.write("main", {key:"power", value:true});
        await ready(controller);
        await controller.volume("main", "absolute", -26);
        expect(links).toHaveLength(0);
        await controller.activate("main");
        expect(links).toHaveLength(1);
        expect(links[0].close).toHaveBeenCalledTimes(1);
        expect(tcp.commands).toEqual(expect.arrayContaining(["PSDYNEQ ON", "PSDYNVOL LIT", "PSREFLEV 5"]));
        expect(controller.snapshot("main").status).toBe("ready");
        await controller.standby("main");
        expect(links).toHaveLength(2);
        expect(links[1].close).toHaveBeenCalledTimes(1);
        expect(tcp.commands).toEqual(expect.arrayContaining(["PSDYNEQ OFF", "PSDYNVOL OFF", "PSREFLEV 0"]));
        expect(http.commands).toEqual(["MV54"]);

        await remote.write("main", {key:"input", value:"GAME"});
        const mark = tcp.commands.length;
        await controller.activate("main");
        expect(links[2].close).toHaveBeenCalledTimes(1);
        expect(controller.snapshot("main").status).toBe("degraded");
        expect(tcp.commands.slice(mark).filter(command => !command.endsWith("?"))).toEqual([]);
        await controller.volume("main", "absolute", -27);
        expect(http.commands.at(-1)).toBe("MV53");
    } finally {
        controller.stop();
        remote.close();
        await tcp.close();
        await http.close();
    }
});

test("disabled, disconnected and unverifiable profile sessions cannot write", async () => {
    expect(() => new ProfileHttpTransport({...config, audyssey:false})).toThrow();
    const http = await receiver();
    const link = {
        open: jest.fn(), read: async () => ({power:true, input:"TV"}),
        write: jest.fn(), close: jest.fn(),
    };
    const transport = new ProfileHttpTransport({...config, port:http.port}, () => link);
    try {
        await expect(transport.beginProfile("TV")).rejects.toThrow();
        await transport.open(() => {}, () => {});
        await transport.beginProfile("TV");
        await expect(transport.write("main", {key:"dynamicEQ", value:true})).rejects.toThrow();
        link.open.mock.calls[0][0]("main", {input:"GAME"});
        expect(link.close).toHaveBeenCalledTimes(1);
        expect(link.write).not.toHaveBeenCalled();
    } finally {
        transport.close();
        await http.close();
    }
});
