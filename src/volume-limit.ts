import type { ZoneConfig } from "./contracts";

// Missing receiver limits never grant extra headroom. Even a fixed or custom
// ceiling must respect a lower hardware limit.
export function volumeLimit(config: ZoneConfig, receiverMax?: number): number {
    const hardware = receiverMax !== undefined && Number.isFinite(receiverMax)
        ? Math.min(receiverMax, 18) : undefined;
    if (config.maxVolumeMode === "dynamic" && config.maxDb === undefined) return hardware ?? 0;
    return Math.min(config.maxDb ?? 0, hardware ?? Infinity);
}
