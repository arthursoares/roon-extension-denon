export type Zone = "main" | "zone2";
export type Profile = {
    dynamicEQ?: boolean;
    dynamicVolume?: "OFF" | "LIT" | "MED" | "HEV";
    referenceLevel?: 0 | 5 | 10 | 15;
    multEQ?: "AUDYSSEY" | "BYP.LR" | "FLAT" | "OFF";
};
export interface ZoneConfig {
    zone: Zone;
    name: string;
    input?: string;
    maxVolumeMode?: "dynamic" | "fixed";
    maxDb?: number;
    startupDb?: number;
    profile?: Profile;
    restore?: boolean;
    powerOffBoth?: boolean;
}
export interface ReceiverConfig {
    id: string;
    host: string;
    port?: number;
    transport: "telnet" | "http";
    zones: ZoneConfig[];
    inputs?: string[];
    audyssey?: boolean;
}
export interface Settings {
    version: 1;
    receivers: ReceiverConfig[];
}
export interface Observed extends Profile {
    power?: boolean;
    input?: string;
    volumeDb?: number;
    maxDb?: number;
    muted?: boolean;
}
export interface Capabilities {
    inputs?: string[];
    volume: boolean;
    audyssey: boolean;
    model?: string;
}
export interface Snapshot extends Observed {
    status: "offline" | "connecting" | "ready" | "degraded";
    capabilities: Capabilities;
    lastSeen?: number;
    warning?: string;
}
export type Change = {
    [K in keyof Observed]-?: { key: K; value: NonNullable<Observed[K]> }
}[Exclude<keyof Observed, "maxDb">];

// All calls for a physical receiver are serialized by its controller.
export interface Transport {
    open(update: (zone: Zone, state: Observed) => void, lost: () => void): Promise<void>;
    capabilities(zone: Zone): Capabilities;
    read(zone: Zone): Promise<Observed>;
    // Only return receiver-confirmed state. Never retry a write on timeout.
    write(zone: Zone, change: Change): Promise<Observed>;
    // Optional short-lived connection for transports that cannot read Audyssey.
    beginProfile?(input: string): Promise<Observed>;
    endProfile?(): void;
    close(): void;
}
export interface Controller {
    readonly config: ReceiverConfig;
    start(): void;
    stop(): void;
    snapshot(zone: Zone): Snapshot;
    subscribe(update: (zone: Zone, state: Snapshot) => void): () => void;
    volume(zone: Zone, mode: "absolute" | "relative", db: number): Promise<void>;
    mute(zone: Zone, mode: "on" | "off" | "toggle"): Promise<void>;
    activate(zone: Zone): Promise<void>;
    standby(zone: Zone): Promise<void>;
}
