"use strict";
const { EventEmitter } = require("node:events");
const dgram = require("node:dgram");
const { discover } = require("../../dist/discovery");

let socket;
beforeEach(() => {
    jest.useFakeTimers();
    socket = Object.assign(new EventEmitter(), {send: jest.fn(), close: jest.fn()});
    jest.spyOn(dgram, "createSocket").mockReturnValue(socket);
});
afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
});

test("one opt-in query merges repeat advertisements and closes the socket", async () => {
    const result = discover();
    expect(socket.send).toHaveBeenCalledWith(
        expect.stringContaining("M-SEARCH"), 1900, "239.255.255.250", expect.any(Function),
    );
    const reply = Buffer.from("HTTP/1.1 200 OK\r\nSERVER: Marantz AVR\r\n\r\n");
    for (let i = 0; i < 2; i++) socket.emit("message", reply, {address: "192.0.2.1"});
    jest.advanceTimersByTime(3000);
    await expect(result).resolves.toEqual([{host: "192.0.2.1", brand: "marantz"}]);
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(socket.close).toHaveBeenCalledTimes(1);
});

test("cleanup still occurs when multicast is unavailable", async () => {
    socket.send.mockImplementation((_, __, ___, callback) => callback(new Error("offline")));
    await expect(discover()).rejects.toThrow("offline");
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
});
