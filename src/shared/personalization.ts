import { isRuntimeEnvironment, type RuntimeEnvironment } from "./runtime/environment";

export interface PersonalizationScope {
  readonly userId: string;
  readonly environment: RuntimeEnvironment;
}
export interface PersonalizationTarget {
  readonly type: string;
  readonly key: string;
}
export interface PersonalizationPolicy {
  readonly targetTypes: readonly string[];
  readonly recentTypes: readonly string[];
  readonly placements: readonly string[];
  readonly maxFavorites: number;
  readonly maxPinnedPerPlacement: number;
  readonly maxRecent: number;
  readonly recentMaxAgeDays: number;
}
interface OwnedTarget extends PersonalizationScope {
  readonly target: PersonalizationTarget;
}
export interface Favorite extends OwnedTarget {
  readonly kind: "favorite";
  readonly createdAt: number;
  readonly version: number;
}
export interface Pinned extends OwnedTarget {
  readonly kind: "pinned";
  readonly placement: string;
  readonly displayOrder: number;
  readonly createdAt: number;
  readonly version: number;
}
export interface Recent extends OwnedTarget {
  readonly kind: "recent";
  readonly lastAccessedAt: number;
}
export type PersonalizationRecord = Favorite | Pinned | Recent;
export interface PinnedPlacement extends PersonalizationScope {
  readonly placement: string;
  readonly version: number;
  readonly items: readonly Pinned[];
}
export type TargetObservation =
  | { readonly target: PersonalizationTarget; readonly status: "authorized"; readonly label: string }
  | { readonly target: PersonalizationTarget; readonly status: "denied" | "deleted" | "unavailable" };
export type PersonalizationResolver = (
  scope: Readonly<PersonalizationScope>,
  targets: readonly Readonly<PersonalizationTarget>[],
) => Promise<readonly TargetObservation[]>;
export type ResolvedPersonalizationItem =
  | { readonly kind: "favorite"; readonly target: PersonalizationTarget; readonly label: string }
  | { readonly kind: "pinned"; readonly target: PersonalizationTarget; readonly label: string; readonly placement: string; readonly displayOrder: number }
  | { readonly kind: "recent"; readonly target: PersonalizationTarget; readonly label: string; readonly lastAccessedAt: number };
export type PersonalizationResolution =
  | { readonly status: "ready"; readonly items: readonly ResolvedPersonalizationItem[] }
  | { readonly status: "unavailable"; readonly items: readonly [] };

const MAX_BATCH = 256;
const DAY_MS = 86_400_000;
const invalid = () => new TypeError("Invalid personalization contract");
const shape = (value: unknown, fields: readonly string[]): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || !fields.every(k => {
    const d = Object.getOwnPropertyDescriptor(value, k);
    return !!d && d.enumerable && Object.hasOwn(d, "value");
  })) throw invalid();
  return value as Record<string, unknown>;
};
const identifier = (v: unknown, max = 128): string => {
  if (typeof v !== "string" || v.length > max || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(v)) throw invalid();
  return v;
};
const integer = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) throw invalid();
  return v;
};
const list = (v: unknown, max: number): string[] => {
  if (!Array.isArray(v) || v.length > max) throw invalid();
  const values = Array.from(v, x => identifier(x, 64));
  if (new Set(values).size !== values.length) throw invalid();
  return values;
};
export function validatePersonalizationPolicy(value: unknown): PersonalizationPolicy {
  const p = shape(value, ["targetTypes", "recentTypes", "placements", "maxFavorites", "maxPinnedPerPlacement", "maxRecent", "recentMaxAgeDays"]);
  const targetTypes = list(p.targetTypes, 32), recentTypes = list(p.recentTypes, 32), placements = list(p.placements, 16);
  if (!targetTypes.length || recentTypes.some(t => !targetTypes.includes(t))) throw invalid();
  const maxFavorites = integer(p.maxFavorites, 1, 100);
  const maxPinnedPerPlacement = integer(p.maxPinnedPerPlacement, 1, 100);
  const maxRecent = integer(p.maxRecent, 1, 100);
  const recentMaxAgeDays = integer(p.recentMaxAgeDays, 1, 365);
  if (maxFavorites + placements.length * maxPinnedPerPlacement + maxRecent > MAX_BATCH) throw invalid();
  return Object.freeze({ targetTypes: Object.freeze(targetTypes), recentTypes: Object.freeze(recentTypes), placements: Object.freeze(placements), maxFavorites, maxPinnedPerPlacement, maxRecent, recentMaxAgeDays });
}
export function validatePersonalizationScope(value: unknown): PersonalizationScope {
  const s = shape(value, ["userId", "environment"]);
  if (!isRuntimeEnvironment(s.environment)) throw invalid();
  return Object.freeze({ userId: identifier(s.userId), environment: s.environment });
}
export function validatePersonalizationTarget(value: unknown, policy: PersonalizationPolicy): PersonalizationTarget {
  const t = shape(value, ["type", "key"]);
  const type = identifier(t.type, 64);
  if (!policy.targetTypes.includes(type)) throw invalid();
  return Object.freeze({ type, key: identifier(t.key) });
}
const targetIdentity = (t: PersonalizationTarget) => JSON.stringify([t.type, t.key]);
const cmp = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
const time = (v: unknown, now: number) => integer(v, 1, now);
export function canRecordRecent(value: unknown, policy: PersonalizationPolicy): boolean {
  try {
    const p = validatePersonalizationPolicy(policy);
    return p.recentTypes.includes(validatePersonalizationTarget(value, p).type);
  } catch { return false; }
}
function validateRecord(value: unknown, scope: PersonalizationScope, policy: PersonalizationPolicy, now: number): PersonalizationRecord {
  if (typeof value !== "object" || value === null) throw invalid();
  const kind = Object.getOwnPropertyDescriptor(value, "kind")?.value;
  const common = ["kind", "userId", "environment", "target"];
  const r = shape(value, kind === "favorite" ? [...common, "createdAt", "version"] :
    kind === "pinned" ? [...common, "createdAt", "version", "placement", "displayOrder"] :
    kind === "recent" ? [...common, "lastAccessedAt"] : []);
  if (r.userId !== scope.userId || r.environment !== scope.environment) throw invalid();
  const base = { ...scope, target: validatePersonalizationTarget(r.target, policy) };
  if (kind === "favorite") return Object.freeze({ ...base, kind, createdAt: time(r.createdAt, now), version: integer(r.version, 1) });
  if (kind === "recent") return Object.freeze({ ...base, kind, lastAccessedAt: time(r.lastAccessedAt, now) });
  if (kind === "pinned") {
    const placement = identifier(r.placement, 64);
    if (!policy.placements.includes(placement)) throw invalid();
    return Object.freeze({ ...base, kind, placement, displayOrder: integer(r.displayOrder, 0, policy.maxPinnedPerPlacement - 1), createdAt: time(r.createdAt, now), version: integer(r.version, 1) });
  }
  throw invalid();
}
export function validatePersonalizationRecords(value: unknown, scope: PersonalizationScope, policy: PersonalizationPolicy, now: number): readonly PersonalizationRecord[] {
  const s = validatePersonalizationScope(scope), p = validatePersonalizationPolicy(policy);
  integer(now, 1);
  if (!Array.isArray(value) || value.length > p.maxFavorites + p.placements.length * p.maxPinnedPerPlacement + p.maxRecent) throw invalid();
  const records = Array.from(value, v => validateRecord(v, s, p, now));
  const ids = new Set<string>(), orders = new Map<string, number[]>();
  let favorites = 0, recent = 0;
  for (const r of records) {
    const id = JSON.stringify([r.kind, r.kind === "pinned" ? r.placement : null, targetIdentity(r.target)]);
    if (ids.has(id)) throw invalid();
    ids.add(id);
    if (r.kind === "favorite") favorites++;
    if (r.kind === "recent") recent++;
    if (r.kind === "pinned") {
      const order = orders.get(r.placement) ?? [];
      order.push(r.displayOrder);
      orders.set(r.placement, order);
    }
  }
  if (favorites > p.maxFavorites || recent > p.maxRecent) throw invalid();
  for (const order of orders.values()) {
    if (order.length > p.maxPinnedPerPlacement || order.sort((a, b) => a - b).some((v, i) => v !== i)) throw invalid();
  }
  return Object.freeze(records);
}
const kindRank = { favorite: 0, pinned: 1, recent: 2 } as const;
function compareRecords(a: PersonalizationRecord, b: PersonalizationRecord): number {
  const rank = kindRank[a.kind] - kindRank[b.kind];
  if (rank) return rank;
  if (a.kind === "favorite" && b.kind === "favorite") return b.createdAt - a.createdAt || cmp(targetIdentity(a.target), targetIdentity(b.target));
  if (a.kind === "recent" && b.kind === "recent") return b.lastAccessedAt - a.lastAccessedAt || cmp(targetIdentity(a.target), targetIdentity(b.target));
  if (a.kind === "pinned" && b.kind === "pinned") return cmp(a.placement, b.placement) || a.displayOrder - b.displayOrder;
  return 0;
}
/** A pure CAS plan only. The future store must enforce expectedVersion atomically. */
export function planPinnedReorder(scope: PersonalizationScope, policy: PersonalizationPolicy, now: number,
  current: PinnedPlacement, expectedVersion: number, orderedTargets: readonly PersonalizationTarget[],
): PinnedPlacement {
  const s = validatePersonalizationScope(scope), p = validatePersonalizationPolicy(policy);
  const c = shape(current, ["userId", "environment", "placement", "version", "items"]);
  if (c.userId !== s.userId || c.environment !== s.environment) throw invalid();
  const placement = identifier(c.placement, 64);
  if (!p.placements.includes(placement)) throw invalid();
  const version = integer(c.version, 0);
  integer(expectedVersion, 0);
  if (version !== expectedVersion) throw new Error("version_conflict");
  const items = validatePersonalizationRecords(c.items, s, p, now);
  if (items.some(r => r.kind !== "pinned" || r.placement !== placement) ||
      (version === 0 && items.length !== 0) || !Array.isArray(orderedTargets) ||
      orderedTargets.length !== items.length) throw invalid();
  const old = new Map((items as readonly Pinned[]).map(item => [targetIdentity(item.target), item]));
  const targets = Array.from(orderedTargets, t => validatePersonalizationTarget(t, p));
  const ids = targets.map(targetIdentity);
  if (new Set(ids).size !== ids.length || ids.some(id => !old.has(id))) throw invalid();
  const nextVersion = integer(version + 1, 1);
  const next = ids.map((id, i) => {
    const item = old.get(id);
    if (!item) throw invalid();
    return Object.freeze({ ...item, displayOrder: i, version: item.displayOrder === i ? item.version : integer(item.version + 1, 1) });
  });
  return Object.freeze({ ...s, placement, version: nextVersion, items: Object.freeze(next) });
}
const unavailable = (): PersonalizationResolution => ({ status: "unavailable", items: [] });
/** Server use only. Each call must use current authorization; never reuse observations. */
export async function resolvePersonalization(
  scope: PersonalizationScope, policy: PersonalizationPolicy, records: unknown, now: number, resolver: PersonalizationResolver,
): Promise<PersonalizationResolution> {
  try {
    const s = validatePersonalizationScope(scope), p = validatePersonalizationPolicy(policy);
    const validated = validatePersonalizationRecords(records, s, p, now);
    const visible = validated.filter(r => r.kind !== "recent" ||
      (p.recentTypes.includes(r.target.type) && r.lastAccessedAt >= now - p.recentMaxAgeDays * DAY_MS)).sort(compareRecords);
    const distinct = new Map(visible.map(r => [targetIdentity(r.target), r.target]));
    if (!distinct.size) return { status: "ready", items: [] };
    const reply = await resolver(s, Object.freeze([...distinct.values()]));
    if (!Array.isArray(reply) || reply.length !== distinct.size) return unavailable();
    const observed = new Map<string, string | null>();
    for (const value of reply) {
      if (typeof value !== "object" || value === null) return unavailable();
      const status = Object.getOwnPropertyDescriptor(value, "status")?.value;
      if (!["authorized", "denied", "deleted", "unavailable"].includes(status)) return unavailable();
      const r = shape(value, status === "authorized" ? ["target", "status", "label"] : ["target", "status"]);
      const id = targetIdentity(validatePersonalizationTarget(r.target, p));
      if (!distinct.has(id) || observed.has(id) || status === "unavailable") return unavailable();
      if (status === "authorized") {
        if (typeof r.label !== "string" || !r.label.trim() || r.label.length > 160 || Array.from(r.label).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return unavailable();
        observed.set(id, r.label);
      } else observed.set(id, null);
    }
    const items: ResolvedPersonalizationItem[] = [];
    for (const r of visible) {
      const label = observed.get(targetIdentity(r.target));
      if (typeof label !== "string") continue;
      const base = { target: r.target, label };
      if (r.kind === "favorite") items.push({ ...base, kind: r.kind });
      else if (r.kind === "pinned") items.push({ ...base, kind: r.kind, placement: r.placement, displayOrder: r.displayOrder });
      else items.push({ ...base, kind: r.kind, lastAccessedAt: r.lastAccessedAt });
    }
    return { status: "ready", items };
  } catch { return unavailable(); }
}

/** Internal server storage contract; raw references are not an authorized API response. */
export interface PersonalizationStore {
  listRecords(): Promise<readonly PersonalizationRecord[]>;
  addFavorite(target: PersonalizationTarget): Promise<"added" | "already_present" | "limit">;
  removeFavorite(target: PersonalizationTarget): Promise<boolean>;
  getPinned(placement: string): Promise<PinnedPlacement>;
  pin(placement: string, target: PersonalizationTarget, expectedVersion: number): Promise<PinnedPlacement>;
  unpin(placement: string, target: PersonalizationTarget, expectedVersion: number): Promise<PinnedPlacement>;
  reorderPinned(placement: string, targets: readonly PersonalizationTarget[], expectedVersion: number): Promise<PinnedPlacement>;
  recordRecent(target: PersonalizationTarget): Promise<void>;
  pruneRecent(): Promise<void>;
}
