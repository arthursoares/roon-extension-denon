"use strict";
const assert = require("node:assert/strict");
const { ReceiverController } = require("../dist/controller");
const { startSimulator } = require("../dist/simulator");
const { TelnetTransport } = require("../dist/telnet");

async function exercise(cycles) {
    assert(Number.isSafeInteger(cycles) && cycles > 0, "Provide a positive number of cycles");
    const config = {
        id: "soak", host: "127.0.0.1", transport: "telnet",
        zones: [{zone:"main", name:"Main", input:"CD", maxDb:-20}, {zone:"zone2", name:"Patio"}],
    };
    let active = await startSimulator();
    const controller = new ReceiverController(config,
        () => new TelnetTransport({...config, port: active.port}, 1000),
        {pollMs: 2000, retryMs: 5});
    const ready = () => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            off();
            reject(new Error("Controller did not recover"));
        }, 5000);
        const off = controller.subscribe((zone, state) => {
            if (zone === "zone2" && state.status === "ready") {
                off();
                clearTimeout(timer);
                resolve();
            }
        });
    });
    try {
        let next = ready();
        controller.start();
        for (let i = 0; i < cycles; i++) {
            await next;
            assert(active.commands.every(command => command.endsWith("?")));
            await controller.activate("main");
            await Promise.all(Array.from({length: 50}, (_, n) =>
                controller.volume("main", "absolute", -45 + n)));
            assert.equal(controller.snapshot("main").volumeDb, -20);
            assert.deepEqual(active.commands.filter(command => /^MV\d/.test(command)), ["MV60"]);
            if (i + 1 < cycles) {
                const old = active;
                active = await startSimulator();
                next = ready();
                await old.close(); // Real socket loss, no application restart.
            }
        }
        console.log(JSON.stringify({ cycles, reconnects: cycles - 1, volumeRequests: cycles * 50 }));
    } finally {
        controller.stop();
        await active.close();
    }
}

exercise(Number(process.argv[2] ?? 100)).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
