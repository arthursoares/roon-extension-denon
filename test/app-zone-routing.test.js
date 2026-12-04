"use strict";

const { mockApp, Options } = require("./fixtures/app");

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
});

test("retained source control routes to the live receiver and zone after settings change", async () => {
    const { app, settings, settingsService, source, volume, receivers } = mockApp({
        configureReceiver(client, index) {
            if (index === 1) client.getZone2.mockResolvedValue(Options.Zone2Options.Off);
        },
    });
    app.start();
    await jest.advanceTimersByTimeAsync(0);
    const device = source.new_device.mock.calls[0][0];
    expect(device.state.display_name).toBe("Main Zone");

    // Let the old client's standby query finish only after switching zones.
    let finishQuery;
    const pending = { send_complete: jest.fn() };
    receivers[0].getPower.mockImplementationOnce(() => new Promise((resolve) => {
        finishQuery = resolve;
    }));
    device.standby(pending);

    const save = { send_complete: jest.fn() };
    settingsService.save_settings(save, false, {
        values: { ...settings, zone: "zone2", powerOffBothZones: false },
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(save.send_complete).toHaveBeenCalledWith("Success", expect.anything());
    expect(source.new_device).toHaveBeenCalledTimes(1);
    expect(source.new_device.mock.results[0].value.destroy).not.toHaveBeenCalled();
    expect(volume.new_device.mock.results[0].value.destroy).toHaveBeenCalledTimes(1);
    expect(receivers).toHaveLength(2);
    const [oldReceiver, receiver] = receivers;

    finishQuery("ON");
    await jest.advanceTimersByTimeAsync(0);
    expect(receiver.setZone2).toHaveBeenCalledWith(Options.Zone2Options.Off);
    expect(pending.send_complete).toHaveBeenCalledWith("Success");
    expect(oldReceiver.setPower).not.toHaveBeenCalled();
    expect(oldReceiver.setZone2).not.toHaveBeenCalled();

    receiver.getZone2.mockClear();
    receiver.setZone2.mockClear();
    const request = { send_complete: jest.fn() };
    device.standby(request);
    await jest.advanceTimersByTimeAsync(0);
    expect(receiver.getZone2).toHaveBeenCalledTimes(1);
    expect(receiver.setZone2).toHaveBeenCalledWith(Options.Zone2Options.On);
    expect(receiver.getPower).not.toHaveBeenCalled();
    expect(receiver.setPower).not.toHaveBeenCalled();
    expect(request.send_complete).toHaveBeenCalledWith("Success");
});

test("main-zone standby with the both-zones option off only sets main power", async () => {
    const { app, source, receivers } = mockApp({ settings: { powerOffBothZones: false } });
    app.start();
    await jest.advanceTimersByTimeAsync(0);
    const [receiver] = receivers;
    receiver.getPower.mockClear();

    const request = { send_complete: jest.fn() };
    source.new_device.mock.calls[0][0].standby(request);
    await jest.advanceTimersByTimeAsync(0);

    expect(receiver.getPower).toHaveBeenCalledTimes(1);
    expect(receiver.setPower).toHaveBeenCalledWith("STANDBY");
    expect(receiver.getZone2).not.toHaveBeenCalled();
    expect(receiver.setZone2).not.toHaveBeenCalled();
    expect(request.send_complete).toHaveBeenCalledWith("Success");
});

test("both-zone standby starts main power then Zone 2 without waiting for main", async () => {
    const { app, source, receivers } = mockApp();
    app.start();
    await jest.advanceTimersByTimeAsync(0);
    const [receiver] = receivers;
    let finishMain;
    receiver.setPower.mockImplementationOnce(() => new Promise((resolve) => {
        finishMain = resolve;
    }));

    const request = { send_complete: jest.fn() };
    source.new_device.mock.calls[0][0].standby(request);
    await jest.advanceTimersByTimeAsync(0);

    expect(receiver.setPower).toHaveBeenCalledWith("STANDBY");
    expect(receiver.setZone2).toHaveBeenCalledWith(Options.Zone2Options.Off);
    expect(receiver.setPower.mock.invocationCallOrder[0])
        .toBeLessThan(receiver.setZone2.mock.invocationCallOrder[0]);
    expect(request.send_complete).not.toHaveBeenCalled();

    finishMain();
    await jest.advanceTimersByTimeAsync(0);
    expect(request.send_complete).toHaveBeenCalledWith("Success");
});
