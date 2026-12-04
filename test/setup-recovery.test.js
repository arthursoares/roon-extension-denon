"use strict";

const path = require("node:path");
const { mockApp } = require("./fixtures/app");

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllTimers();
    jest.useRealTimers();
});

test("importing app does not load config, construct clients, or start timers", () => {
    const { app, ConfigStore, RoonApi, DenonClient, roon } = mockApp();

    expect(typeof app.start).toBe("function");
    expect(ConfigStore).not.toHaveBeenCalled();
    expect(RoonApi).not.toHaveBeenCalled();
    expect(DenonClient).not.toHaveBeenCalled();
    expect(roon.start_discovery).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
});

test("start registers services, starts receiver setup and watchdog, then starts discovery", async () => {
    const { app, settings, ConfigStore, store, RoonApi, roon, settingsService,
        status, volume, source, DenonClient, receivers } = mockApp();
    const setIntervalSpy = jest.spyOn(global, "setInterval");
    roon.start_discovery.mockImplementation(() => {
        expect(roon.init_services).toHaveBeenCalledWith({
            provided_services: [status, settingsService, volume, source],
        });
        expect(roon.init_services.mock.invocationCallOrder[0])
            .toBeLessThan(DenonClient.mock.invocationCallOrder[0]);
        expect(DenonClient).toHaveBeenCalledWith(settings.hostname);
        expect(receivers[0].connect).toHaveBeenCalledTimes(1);
        expect(receivers[0].connect.mock.invocationCallOrder[0])
            .toBeLessThan(setIntervalSpy.mock.invocationCallOrder[1]);
        expect(jest.getTimerCount()).toBe(2); // receiver keepalive and Roon watchdog
    });

    app.start();
    await jest.advanceTimersByTimeAsync(0);

    expect(roon.start_discovery).toHaveBeenCalledTimes(1);
    expect(ConfigStore).toHaveBeenCalledWith(path.resolve(__dirname, ".."));
    expect(store.load.mock.calls).toEqual([["roonstate"], ["settings"]]);
    const { get_persisted_state, set_persisted_state } = RoonApi.mock.calls[0][0];
    expect(get_persisted_state()).toEqual({});
    const pairedState = { tokens: { core: "test-token" } };
    set_persisted_state(pairedState);
    expect(store.save).toHaveBeenCalledWith("roonstate", pairedState);
    expect(volume.new_device).toHaveBeenCalledTimes(1);
    expect(source.new_device).toHaveBeenCalledTimes(1);
    expect(status.set_status).toHaveBeenLastCalledWith("Connected to receiver", false);
});

test("receiver standby is delivered to the registered Roon source control", async () => {
    const { app, source, receivers } = mockApp();
    app.start();
    await jest.advanceTimersByTimeAsync(0);
    const device = source.new_device.mock.calls[0][0];
    const control = source.new_device.mock.results[0].value;
    expect(device.state.status).toBe("selected");

    receivers[0].emit("powerChanged", "STANDBY");

    expect(control.update_state).toHaveBeenCalledWith({ status: "standby" });
});

test("unexpected receiver close recreates the client after one second", async () => {
    const { app, settings, status, DenonClient, receivers } = mockApp();
    app.start();
    await jest.advanceTimersByTimeAsync(0);

    receivers[0].socket.destroy();
    await jest.advanceTimersByTimeAsync(0); // deliver the asynchronous close
    expect(status.set_status).toHaveBeenLastCalledWith(
        "Connection closed by receiver. Reconnecting...", true,
    );
    await jest.advanceTimersByTimeAsync(999);
    expect(DenonClient).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);

    expect(DenonClient).toHaveBeenCalledTimes(2);
    expect(DenonClient).toHaveBeenLastCalledWith(settings.hostname);
    expect(status.set_status).toHaveBeenLastCalledWith("Connected to receiver", false);
});

test("setup query failure tears down the client and retries after five seconds", async () => {
    const { app, audyssey, status, DenonClient, receivers } = mockApp({
        configureReceiver(client, index) {
            if (index === 0) client.getVolume.mockRejectedValue(new Error("volume timeout"));
        },
    });
    app.start();
    await jest.advanceTimersByTimeAsync(1); // allow the destroyed socket's close to run

    const failed = receivers[0];
    expect(status.set_status).toHaveBeenLastCalledWith(
        "Could not connect receiver: Error: volume timeout", true,
    );
    expect(audyssey.cleanup).toHaveBeenCalledTimes(1);
    expect(failed.socket.destroy).toHaveBeenCalled();
    expect(failed.disconnect).toHaveBeenCalledTimes(1);
    expect(failed.listenerCount("close")).toBe(0);
    expect(failed.socket.listenerCount("close")).toBe(0);
    expect(jest.getTimerCount()).toBe(2); // retry and watchdog, no keepalive

    await jest.advanceTimersByTimeAsync(4998);
    expect(DenonClient).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(DenonClient).toHaveBeenCalledTimes(2);
    expect(status.set_status).toHaveBeenLastCalledWith("Connected to receiver", false);
});

test("clearing hostname through settings cancels a close retry and removes stale controls", async () => {
    const { app, settings, store, settingsService, status, volume, source,
        DenonClient, receivers } = mockApp();
    app.start();
    await jest.advanceTimersByTimeAsync(0);
    receivers[0].socket.destroy();
    await jest.advanceTimersByTimeAsync(0);
    expect(status.set_status).toHaveBeenLastCalledWith(
        "Connection closed by receiver. Reconnecting...", true,
    );

    const request = { send_complete: jest.fn() };
    settingsService.save_settings(request, false, {
        values: { ...settings, hostname: "" },
    });
    await jest.advanceTimersByTimeAsync(1);

    expect(request.send_complete).toHaveBeenCalledWith("Success", expect.anything());
    expect(store.save).toHaveBeenCalledWith("settings", expect.objectContaining({ hostname: "" }));
    expect(volume.new_device.mock.results[0].value.destroy).toHaveBeenCalledTimes(1);
    expect(source.new_device.mock.results[0].value.destroy).toHaveBeenCalledTimes(1);
    expect(status.set_status).toHaveBeenLastCalledWith("Not configured, please check settings.", true);
    expect(jest.getTimerCount()).toBe(1); // watchdog only
    await jest.advanceTimersByTimeAsync(1000);
    expect(DenonClient).toHaveBeenCalledTimes(1);
});
