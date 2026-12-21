import type { Change, Observed, ReceiverConfig, Transport, Zone } from "./contracts";
import { HttpTransport } from "./http";
import { isProfile } from "./protocol";
import { TelnetTransport } from "./telnet";

// HTTP status lacks Audyssey readback. Reserve the AVR's Telnet socket only
// during an explicit profile action, never for discovery, volume or polling.
export class ProfileHttpTransport extends HttpTransport {
    private active?: { link: Transport; state?: Observed };
    private connected = false;

    constructor(config: ReceiverConfig, private readonly connectProfile: () => Transport =
        () => new TelnetTransport({ ...config, transport: "telnet", port: 23 }, undefined, "abort")) {
        super(config, 5000);
        if (!config.audyssey) throw new Error("Audyssey is disabled");
    }

    override async open(...args: Parameters<Transport["open"]>) {
        await super.open(...args);
        this.connected = true;
    }

    override capabilities(zone: Zone) {
        return { ...super.capabilities(zone), audyssey: zone === "main" };
    }

    async beginProfile(input: string): Promise<Observed> {
        if (!this.connected || this.active || !input) throw new Error("Profile connection unavailable");
        const link = this.connectProfile();
        const session = { link, state: undefined as Observed | undefined };
        this.active = session;
        const cancel = () => {
            if (this.active === session) this.endProfile();
        };
        try {
            await link.open((zone, update) => {
                if (zone !== "main") return;
                if (update.power === false || (update.input !== undefined && update.input !== input)) cancel();
            }, cancel);
            if (this.active !== session) throw new Error("Profile session interrupted");
            const state = await link.read("main");
            if (this.active !== session || !state.power || state.input !== input) {
                throw new Error("Receiver input changed before Audyssey could be applied");
            }
            session.state = state;
            return state;
        } catch (error) {
            cancel();
            throw error;
        }
    }

    override async write(zone: Zone, change: Change) {
        if (!isProfile(change.key)) return super.write(zone, change);
        const session = this.active;
        if (zone !== "main" || !session?.state || session.state[change.key] === undefined) {
            throw new Error("Audyssey setting could not be verified");
        }
        return session.link.write(zone, change);
    }

    endProfile() {
        const session = this.active;
        this.active = undefined;
        session?.link.close();
    }

    override close() {
        this.connected = false;
        this.endProfile();
        super.close();
    }
}
