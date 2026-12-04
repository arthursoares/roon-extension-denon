"use strict";

const { EventEmitter } = require("node:events");
const Options = require("../../lib/denon-client/lib/options");

function mockApp({ settings: overrides, configureReceiver = () => {} } = {}) {
    jest.resetModules();

    const settings = {
        hostname: "192.0.2.1",
        zone: "main",
        setsource: Options.InputOptions.CD,
        maxVolumeMode: "fixed",
        powerOffBothZones: true,
        ...overrides,
    };
    const store = {
        load: jest.fn((key) => key === "settings" ? { ...settings } : undefined),
        save: jest.fn(),
    };
    const ConfigStore = jest.fn(() => store);
    const roon = { init_services: jest.fn(), start_discovery: jest.fn() };
    const RoonApi = jest.fn(() => roon);
    const settingsService = { update_settings: jest.fn() };
    const RoonApiSettings = jest.fn((_roon, callbacks) =>
        Object.assign(settingsService, callbacks),
    );
    const status = { set_status: jest.fn() };
    const makeControls = () => ({
        new_device: jest.fn(() => ({ update_state: jest.fn(), destroy: jest.fn() })),
    });
    const volume = makeControls();
    const source = makeControls();
    const audyssey = { cleanup: jest.fn() };
    const AudysseyControl = jest.fn(() => audyssey);

    const receivers = [];
    const DenonClient = jest.fn(() => {
        const client = new EventEmitter();
        const socket = new EventEmitter();
        socket.destroyed = false;
        socket.setTimeout = jest.fn();
        socket.setKeepAlive = jest.fn();
        socket.on("close", (hadError) => client.emit("close", hadError));
        socket.destroy = jest.fn(() => {
            if (socket.destroyed) return;
            socket.destroyed = true;
            setImmediate(() => socket.emit("close", false));
        });
        Object.assign(client, {
            socket,
            connect: jest.fn().mockResolvedValue(),
            disconnect: jest.fn(() => socket.destroy()),
            getVolume: jest.fn().mockResolvedValue(60),
            getMaxVolume: jest.fn().mockResolvedValue(98),
            getMute: jest.fn().mockResolvedValue(Options.MuteOptions.Off),
            getPower: jest.fn().mockResolvedValue("ON"),
            getInput: jest.fn().mockResolvedValue(settings.setsource),
            getZone2: jest.fn().mockResolvedValue(Options.Zone2Options.On),
            setPower: jest.fn().mockResolvedValue(),
            setZone2: jest.fn().mockResolvedValue(),
            setInput: jest.fn().mockResolvedValue(),
            setVolume: jest.fn().mockResolvedValue(),
            setMute: jest.fn().mockResolvedValue(),
        });
        configureReceiver(client, receivers.length);
        receivers.push(client);
        return client;
    });

    jest.doMock("../../src/config-store", () => ConfigStore);
    jest.doMock("../../src/audyssey-control", () => AudysseyControl);
    jest.doMock("../../lib/denon-client", () => ({ DenonClient, Options }));
    jest.doMock("node-roon-api", () => RoonApi);
    jest.doMock("node-roon-api-settings", () => RoonApiSettings);
    jest.doMock("node-roon-api-status", () => jest.fn(() => status));
    jest.doMock("node-roon-api-volume-control", () => jest.fn(() => volume));
    jest.doMock("node-roon-api-source-control", () => jest.fn(() => source));

    return {
        app: require("../../app"),
        settings,
        store,
        ConfigStore,
        roon,
        RoonApi,
        settingsService,
        status,
        volume,
        source,
        audyssey,
        DenonClient,
        receivers,
    };
}

module.exports = { mockApp, Options };
