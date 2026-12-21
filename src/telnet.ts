import { createConnection, type Socket } from "node:net";
import type { Capabilities, Change, Observed, ReceiverConfig, Transport, Zone } from "./contracts";
import { decodeFrame, encodeWrite, isProfile, mainQueries, powerQuery, profileQueries, type Observation, type Query } from "./protocol";

const maxFrameLength = 256;

class RequestTimeout extends Error {
    constructor(command: string) {
        super(`Telnet timed out waiting for ${command}`);
    }
}

interface Pending {
    matches(observation: Observation): boolean;
    resolve(observation: Observation): void;
    reject(error: Error): void;
}

interface Session {
    socket: Socket;
    update: Parameters<Transport["open"]>[0];
    lost: Parameters<Transport["open"]>[1];
    connected: boolean;
    rejectOpen(error: Error): void;
    busy: boolean;
    frame: string;
    frameOwner?: Pending;
    pending?: Pending;
    observed: Record<Zone, Observed>;
    quarantined: Set<keyof Observed>;
}

function stateOf({ key, value }: Observation): Observed {
    return { [key]: value };
}

export class TelnetTransport implements Transport {
    private session?: Session;

    constructor(
        private readonly config: ReceiverConfig,
        private readonly timeoutMs = 2000,
        private readonly profileTimeout: "readback" | "abort" = "readback",
    ) {
        if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
            throw new RangeError("Invalid Telnet timeout");
        }
    }

    async open(update: Session["update"], lost: Session["lost"]): Promise<void> {
        if (this.session) throw new Error("Telnet connection already open or opening");
        const socket = createConnection({ host: this.config.host, port: this.config.port ?? 23 });
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => this.end(session, new Error("Telnet connection timed out"), true), this.timeoutMs);
            const session: Session = {
                socket, update, lost, connected: false,
                rejectOpen: (error) => { clearTimeout(timer); reject(error); },
                busy: false, frame: "", observed: { main: {}, zone2: {} }, quarantined: new Set(),
            };
            this.session = session;
            socket.setEncoding("latin1");
            socket.setNoDelay(true);
            socket.once("connect", () => {
                if (this.session !== session) return;
                clearTimeout(timer);
                session.connected = true;
                resolve();
            });
            socket.on("data", (chunk: string) => this.receive(session, chunk));
            socket.on("error", (error) => this.end(session, error, true));
            socket.once("close", () => this.end(session, new Error("Telnet connection closed"), true));
        });
    }

    capabilities(zone: Zone): Capabilities {
        return zone === "main"
            ? { volume: true, audyssey: this.config.audyssey === true, inputs: this.config.inputs?.slice() }
            : { volume: false, audyssey: false };
    }

    async read(zone: Zone): Promise<Observed> {
        return this.run(async (session) => {
            const keys: (keyof Observed)[] = [];
            // MVMAX is an optional companion frame, not a separate query. Never
            // present a cached limit as if it arrived during this read.
            if (zone === "main") delete session.observed.main.maxDb;
            await this.query(session, powerQuery(zone));
            keys.push("power");
            if (zone === "main") {
                for (const query of mainQueries) {
                    await this.query(session, query);
                    keys.push(query.key);
                }
                keys.push("maxDb");
                for (const query of profileQueries) {
                    if (!this.profileActive(session)) break;
                    if (session.quarantined.has(query.key)) continue;
                    try {
                        await this.query(session, query);
                        keys.push(query.key);
                    } catch (error) {
                        if (!(error instanceof RequestTimeout) || this.session !== session) throw error;
                    }
                }
            }
            const result: Observed = {};
            for (const key of keys) {
                if (isProfile(key) && !this.profileActive(session)) continue;
                const value = session.observed[zone][key];
                if (value !== undefined) Object.assign(result, { [key]: value });
            }
            return result;
        });
    }

    async write(zone: Zone, change: Change): Promise<Observed> {
        return this.run(async (session) => {
            const { command, expected, query } = encodeWrite(zone, change);
            this.requireAvailable(session, query);
            try {
                const confirmed = await this.request(session, command, (event) =>
                    event.zone === zone && event.key === query.key && event.value === expected);
                return this.confirm(session, confirmed, expected, command);
            } catch (error) {
                if (!(error instanceof RequestTimeout)) throw error;
                if (isProfile(query.key) && this.profileTimeout === "abort") {
                    this.end(session, error, true);
                    throw error;
                }
            }

            // Same-value writes and unavailable inputs can both be silent.
            // Never resend the mutation; only ask the receiver what it now reports.
            const observed = await this.query(session, query);
            if (observed.value !== expected) session.update(zone, stateOf(observed));
            return this.confirm(session, observed, expected, command);
        });
    }

    close(): void {
        if (this.session) this.end(this.session, new Error("Telnet connection closed"), false);
    }

    private async run<T>(operation: (session: Session) => Promise<T>): Promise<T> {
        const session = this.session;
        if (!session?.connected) throw new Error("Telnet is not connected");
        if (session.busy) throw new Error("Another Telnet operation is in progress");
        session.busy = true;
        try {
            const result = await operation(session);
            if (this.session !== session) throw new Error("Telnet connection closed");
            return result;
        } finally {
            session.busy = false;
        }
    }

    private end(session: Session, error: Error, notify: boolean): void {
        if (this.session !== session) return;
        this.session = undefined;
        session.socket.destroy();
        session.pending?.reject(error);
        if (!session.connected) session.rejectOpen(error);
        else if (notify) session.lost();
    }

    private profileActive(session: Session): boolean {
        return this.config.audyssey === true && session.observed.main.power === true;
    }

    private requireAvailable(session: Session, query: Query): void {
        if (isProfile(query.key) && !this.profileActive(session)) {
            throw new Error("Telnet Audyssey requires an enabled, powered-on main zone");
        }
        if (session.quarantined.has(query.key)) {
            throw new Error(`Telnet ${query.key} did not respond on this connection`);
        }
    }

    private confirm(session: Session, observed: Observation, expected: Change["value"], command: string): Observed {
        if (observed.value !== expected || session.observed[observed.zone][observed.key] !== expected) {
            throw new Error(`Telnet receiver did not confirm ${command}`);
        }
        return stateOf(observed);
    }

    private async query(session: Session, query: Query): Promise<Observation> {
        this.requireAvailable(session, query);
        try {
            return await this.request(session, query.command, (event) => event.zone === query.zone && event.key === query.key);
        } catch (error) {
            if (error instanceof RequestTimeout) {
                // There is no request ID on the wire. A late reply cannot be
                // distinguished from a later same-field query on this socket.
                if (isProfile(query.key)) session.quarantined.add(query.key);
                else this.end(session, error, true);
            }
            throw error;
        }
    }

    private request(session: Session, command: string, matches: Pending["matches"]): Promise<Observation> {
        if (this.session !== session || !session.connected) return Promise.reject(new Error("Telnet is not connected"));
        return new Promise((resolve, reject) => {
            const finish = () => {
                clearTimeout(timer);
                if (session.pending === pending) session.pending = undefined;
            };
            const pending: Pending = {
                matches,
                resolve: (value) => { finish(); resolve(value); },
                reject: (error) => { finish(); reject(error); },
            };
            const timer = setTimeout(() => pending.reject(new RequestTimeout(command)), this.timeoutMs);
            session.pending = pending;
            session.socket.write(`${command}\r`, (error) => {
                if (error) this.end(session, error, true);
            });
        });
    }

    private receive(session: Session, chunk: string): void {
        let start = 0;
        while (this.session === session && start < chunk.length) {
            const end = chunk.indexOf("\r", start);
            let part = chunk.slice(start, end === -1 ? chunk.length : end);
            if (!session.frame && part.startsWith("\n")) part = part.slice(1);
            if (session.frame.length + part.length > maxFrameLength) {
                this.end(session, new Error("Telnet frame exceeded maximum length"), true);
                return;
            }
            if (!session.frame && part) session.frameOwner = session.pending;
            session.frame += part;
            if (end === -1) return;

            const observation = decodeFrame(session.frame);
            const owner = session.frameOwner;
            session.frame = "";
            session.frameOwner = undefined;
            if (observation && !session.quarantined.has(observation.key)
                && (!isProfile(observation.key) || this.profileActive(session))) {
                Object.assign(session.observed[observation.zone], stateOf(observation));
                if (observation.zone === "main" && observation.key === "power" && !observation.value) {
                    for (const profile of profileQueries) delete session.observed.main[profile.key];
                }
                if (owner && owner === session.pending && owner.matches(observation)) owner.resolve(observation);
                else session.update(observation.zone, stateOf(observation));
            }
            start = end + 1;
        }
    }
}
