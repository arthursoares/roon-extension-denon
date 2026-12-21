import type { Change, Observed, Profile } from "./contracts.js";

// Apply order matters on Denon/Marantz: MultEQ first, then the loudness features.
export const PROFILE_KEYS = ["multEQ", "dynamicEQ", "referenceLevel", "dynamicVolume"] as const satisfies readonly (keyof Profile)[];
export type ProfileKey = (typeof PROFILE_KEYS)[number];

export type RestoreKey = "input" | ProfileKey;
export const RESTORE_KEYS: readonly RestoreKey[] = ["input", ...PROFILE_KEYS];
export type RestoreState = Partial<Record<RestoreKey, string | number | boolean>>;

export const OBSERVED_KEYS = ["power", "input", "volumeDb", "maxDb", "muted", ...PROFILE_KEYS] as const satisfies readonly (keyof Observed)[];

export function definedProfileKeys(profile: Profile | undefined): ProfileKey[] {
    if (!profile) return [];
    return PROFILE_KEYS.filter((key) => profile[key] !== undefined);
}

export function makeChange(key: Change["key"], value: unknown): Change {
    return { key, value } as Change;
}
