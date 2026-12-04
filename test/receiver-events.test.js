"use strict";

const { mockApp, Options } = require("./fixtures/app");

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
});

test.each([
    ["powerChanged", "STANDBY"],
    ["inputChanged", Options.InputOptions.CD],
    ["muteChanged", Options.MuteOptions.On],
    ["masterVolumeChanged", 50],
    ["masterVolumeMaxChanged", 70],
])("ignores %s before the receiver state is initialized", async (event, value) => {
    const { app, receivers, source, volume } = mockApp();
    app.start();

    expect(receivers[0].listenerCount(event)).toBe(1);
    expect(() => receivers[0].emit(event, value)).not.toThrow();
    expect(source.new_device).not.toHaveBeenCalled();
    expect(volume.new_device).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(0);
});

test("publishes receiver mute and volume changes to Roon", async () => {
    const { app, receivers, volume } = mockApp();
    app.start();
    await jest.advanceTimersByTimeAsync(0);
    const [{ state }] = volume.new_device.mock.calls[0];
    const { update_state } = volume.new_device.mock.results[0].value;

    receivers[0].emit("muteChanged", Options.MuteOptions.On);
    receivers[0].emit("masterVolumeChanged", 55);

    expect(state).toMatchObject({ is_muted: true, volume_value: -25 });
    expect(update_state.mock.calls).toEqual([
        [{ is_muted: true }],
        [{ volume_value: -25 }],
    ]);
});

test("keeps the Roon source control selected until a supported status change", async () => {
    const { app, receivers, source } = mockApp();
    app.start();
    await jest.advanceTimersByTimeAsync(0);
    const [{ state }] = source.new_device.mock.calls[0];
    const { update_state } = source.new_device.mock.results[0].value;

    receivers[0].emit("inputChanged", "DVD");
    expect(state.Input).toBe("DVD");
    expect(update_state).not.toHaveBeenCalled();

    receivers[0].emit("inputChanged", Options.InputOptions.CD);
    expect(update_state).toHaveBeenLastCalledWith({ status: "selected" });
});
