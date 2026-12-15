import { DEFAULTS } from "./defaults.js";

export const LEASE_MS = 120_000;
export const HEARTBEAT_MS = 20_000;

export type InsideOutConfig = { enabled: boolean; intervalMinutes: number; maxInteractions: number; maxContextTokens: number; baselineMinInteractions: number;
  /** Work lease per pass (ms); renewed every `heartbeatMs`, which must be shorter. */
  leaseMs?: number; heartbeatMs?: number;
  /** Concurrent decision-model grading calls per source (`1` = serial, `0` = unlimited). */
  gradeConcurrency?: number };
export function resolveInsideOut(value: unknown): InsideOutConfig {
  const defaults: Required<InsideOutConfig> = { enabled: false, intervalMinutes: DEFAULTS.insideOut.defaultIntervalMinutes,
    maxInteractions: DEFAULTS.insideOut.defaultMaxInteractions, maxContextTokens: DEFAULTS.insideOut.defaultMaxContextTokens,
    baselineMinInteractions: DEFAULTS.insideOut.defaultBaselineMinInteractions, leaseMs: LEASE_MS, heartbeatMs: HEARTBEAT_MS,
    gradeConcurrency: DEFAULTS.insideOut.gradeConcurrency };
  if (value === undefined) return defaults;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("insideOut must be an object");
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) if (!Object.hasOwn(defaults, key)) throw new Error(`Unknown insideOut.${key}`);
  // Only an omitted key takes the default: an explicit `null` is a config error, never a silent default.
  const enabled = v.enabled === undefined ? defaults.enabled : v.enabled;
  if (typeof enabled !== "boolean") throw new Error("insideOut.enabled must be boolean");
  const integer = (key: Exclude<keyof InsideOutConfig, "enabled">, min: number, max: number) => {
    const n = v[key] === undefined ? defaults[key] : v[key];
    if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) throw new Error(`Invalid insideOut.${key}`);
    return n;
  };
  // `maxInteractions: 0` means unlimited; the context budget has no ceiling beyond what the operator's model accepts.
  // The pass timer chunks long periods (`long-timer.ts`), so only the safe ms conversion bounds `intervalMinutes`.
  return { enabled, intervalMinutes: integer("intervalMinutes", 0, Math.floor(Number.MAX_SAFE_INTEGER / 60_000)),
    maxInteractions: integer("maxInteractions", 0, Number.MAX_SAFE_INTEGER),
    maxContextTokens: integer("maxContextTokens", 256, Number.MAX_SAFE_INTEGER),
    baselineMinInteractions: integer("baselineMinInteractions", 1, Number.MAX_SAFE_INTEGER),
    gradeConcurrency: integer("gradeConcurrency", 0, Number.MAX_SAFE_INTEGER),
    ...leaseTiming(integer("leaseMs", 2, Number.MAX_SAFE_INTEGER), v.heartbeatMs === undefined ? undefined : integer("heartbeatMs", 1, Number.MAX_SAFE_INTEGER)) };
}

/** An unset heartbeat keeps the default 1:6 renewal ratio against a configured lease. */
function leaseTiming(leaseMs: number, configuredHeartbeatMs: number | undefined) {
  const heartbeatMs = configuredHeartbeatMs ?? Math.max(1, Math.min(HEARTBEAT_MS, Math.floor(leaseMs / 6)));
  if (heartbeatMs >= leaseMs) throw new Error("insideOut.heartbeatMs must be shorter than insideOut.leaseMs");
  return { leaseMs, heartbeatMs };
}
