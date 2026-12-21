import { createServer, type Socket } from "node:net";

const sources = new Set([
    "PHONO", "CD", "TUNER", "DVD", "HDP", "BD", "TV", "SAT/CBL", "SAT", "CBL/SAT",
    "DVR", "GAME", "GAME2", "V.AUX", "AUX1", "AUX2", "AUX3", "AUX4", "AUX5",
    "AUX6", "AUX7", "MPLAY", "NET", "NET/USB", "USB/IPOD", "USB", "IPOD", "BT",
    "IRADIO", "SPOTIFY", "SERVER", "NETWORK",
]);

/** Persistent, loopback-only Denon-style receiver for tests and the CLI demo. */
export async function startSimulator(): Promise<{ port: number; commands: string[]; close(): Promise<void> }> {
    const state: Record<string, string> = {
        ZM: "OFF", Z2: "OFF", SI: "TV", MV: "40", MU: "OFF",
        PSDYNEQ: "OFF", PSDYNVOL: "OFF", PSREFLEV: "0", PSMULTEQ: "AUDYSSEY",
    };
    const maxVolume = 98;
    const commands: string[] = [];
    const sockets = new Set<Socket>();

    function response(command: string): string {
        const key = command.startsWith("PS") ? command.split(" ")[0] : command.slice(0, 2);
        if (!Object.hasOwn(state, key) || (key.startsWith("PS") && state.ZM !== "ON")) return "";
        const prefix = key.startsWith("PS") ? `${key} ` : key;
        if (!command.startsWith(prefix)) return "";
        const value = command.slice(prefix.length);
        if (value === "?") {
            return `${prefix}${state[key]}\r${key === "MV" ? `MVMAX ${maxVolume}0\r` : ""}`;
        }

        let next = value;
        switch (key) {
            case "ZM":
            case "Z2":
            case "MU":
            case "PSDYNEQ":
                if (value !== "ON" && value !== "OFF") return "";
                break;
            case "SI":
                if (!sources.has(value)) return "";
                break;
            case "MV":
                if (!/^\d{2}5?$/.test(value)) return "";
                if (Number(value.slice(0, 2)) + (value[2] ? 0.5 : 0) > maxVolume) next = String(maxVolume);
                break;
            case "PSDYNVOL":
                if (!["OFF", "LIT", "MED", "HEV"].includes(value)) return "";
                break;
            case "PSREFLEV":
                if (!["0", "5", "10", "15"].includes(value)) return "";
                break;
            case "PSMULTEQ":
                if (!["AUDYSSEY", "BYP.LR", "FLAT", "OFF"].includes(value)) return "";
                break;
        }
        if (state[key] === next) return "";
        state[key] = next;
        return `${prefix}${next}\r`;
    }

    const server = createServer((socket) => {
        sockets.add(socket);
        socket.setEncoding("latin1");
        socket.setNoDelay(true);
        socket.on("error", () => socket.destroy());
        socket.once("close", () => sockets.delete(socket));
        let buffer = "";
        socket.on("data", (chunk: string) => {
            buffer += chunk;
            let end: number;
            while ((end = buffer.indexOf("\r")) !== -1) {
                if (end > 256) return void socket.destroy();
                const command = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                if (!command) continue;
                commands.push(command);
                const reply = response(command);
                if (reply) {
                    for (const peer of command.endsWith("?") ? [socket] : sockets) peer.write(reply);
                }
            }
            if (buffer.length > 256) socket.destroy();
        });
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Simulator did not bind a TCP port");
    let closing: Promise<void> | undefined;
    return {
        port: address.port,
        commands,
        close() {
            closing ??= new Promise<void>((resolve, reject) => {
                server.close((error) => { if (error) reject(error); else resolve(); });
                for (const socket of sockets) socket.destroy();
            });
            return closing;
        },
    };
}
