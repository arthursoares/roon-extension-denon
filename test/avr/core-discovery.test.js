"use strict";
const sood = require("node-roon-api/sood");
const original = process.env.ROON_CORE_IP;

afterEach(() => {
    if (original === undefined) delete process.env.ROON_CORE_IP;
    else process.env.ROON_CORE_IP = original;
});

test.each([
    ["192.0.2.10", "192.0.2.10"],
    ["", "239.255.90.90"],
])("SOOD query destination for pin '%s'", (pin, expected) => {
    process.env.ROON_CORE_IP = pin;
    const sdk = sood({log: jest.fn()});
    const send = jest.fn();
    sdk._unicast.send_sock = {send};
    sdk.query({query_service_id: "fixture"});
    expect(send).toHaveBeenCalledTimes(1);
    const [frame, offset, length, port, address] = send.mock.calls[0];
    expect(frame.subarray(offset, length).toString("ascii")).toContain("fixture");
    expect({port, address}).toEqual({port: 9003, address: expected});
});
