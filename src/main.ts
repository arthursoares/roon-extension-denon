import { resolve } from "node:path";
import type { ReceiverConfig } from "./contracts";
import { ReceiverController } from "./controller";
import { TelnetTransport } from "./telnet";
import { HttpTransport } from "./http";
import { ProfileHttpTransport } from "./profile-http";
import { startSimulator } from "./simulator";
import { Storage } from "./storage";
import { discover } from "./discovery";
import { run } from "./runtime";

export function createController(config: ReceiverConfig) {
    const http = config.transport === "http";
    return new ReceiverController(config, () => {
        if (!http) return new TelnetTransport(config);
        if (config.audyssey) return new ProfileHttpTransport(config);
        return new HttpTransport(config, 5000);
    }, {pollMs: http ? 1500 : 30_000});
}

export async function demo() {
    const simulator = await startSimulator();
    const receiver = createController({
        id: "demo", host: "127.0.0.1", transport: "telnet", port: simulator.port,
        zones: [{ name: "Demo", zone: "main", maxDb: -15, input: "CD" }],
    });
    try {
        await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error("Simulator unavailable")), 8000);
            const off = receiver.subscribe((zone, state) => {
                if (zone !== "main" || state.status !== "ready") return;
                clearTimeout(timeout);
                off();
                resolve();
            });
            receiver.start();
        });
        await receiver.activate("main");
        await receiver.volume("main", "absolute", -25);
        await receiver.mute("main", "on");
        const listening = receiver.snapshot("main");
        await receiver.standby("main");
        const standby = receiver.snapshot("main");
        if (!listening.power || listening.input !== "CD" || listening.volumeDb !== -25 ||
            !listening.muted || standby.power !== false) throw new Error("Simulator mismatch");
        return { mode: "loopback", listening, standby };
    } finally {
        receiver.stop();
        await simulator.close();
    }
}

async function main(args: string[]) {
    const storage = new Storage(resolve(process.env.ROON_AVR_DATA || "data/denon-marantz"));
    if (args.length === 2 && args[0] === "--import") return storage.import(args[1]);
    if (args.length > 1) throw new Error("Unexpected arguments");
    switch (args[0] ?? "--live") {
        case "--demo": return console.log(JSON.stringify(await demo()));
        case "--discover": return console.log(JSON.stringify(await discover()));
        case "--status": return console.log(JSON.stringify(storage.status()));
        case "--live": {
            // Install handlers before run() publishes its first heartbeat. Signal
            // callbacks execute after synchronous initialization returns.
            let app: ReturnType<typeof run>;
            const shutdown = () => { app.stop(); process.exit(0); };
            process.once("SIGTERM", shutdown);
            process.once("SIGINT", shutdown);
            try {
                app = run(storage, createController);
            } catch (error) {
                process.off("SIGTERM", shutdown);
                process.off("SIGINT", shutdown);
                throw error;
            }
            return;
        }
        default: throw new Error("Usage: [--live | --demo | --discover | --import FILE | --status] (default: --live)");
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).catch(error => {
        console.error("[avr-control]", error.message);
        process.exitCode = 1;
    });
}
