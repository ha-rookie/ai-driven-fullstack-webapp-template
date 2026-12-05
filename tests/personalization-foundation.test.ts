import assert from "node:assert/strict";
import test from "node:test";
import {
  validatePersonalizationPolicy, validatePersonalizationTarget, validatePersonalizationRecords,
  canRecordRecent, resolvePersonalization, planPinnedReorder,
  type PersonalizationPolicy, type PersonalizationScope, type PersonalizationTarget,
  type Favorite, type Pinned, type Recent, type PersonalizationResolver, type PinnedPlacement,
} from "../src/shared/personalization";

const now = 2_000_000_000_000, day = 86_400_000;
const scope: PersonalizationScope = { userId: "user-a", environment: "local" };
const policy: PersonalizationPolicy = { targetTypes: ["app", "saved_view", "document", "sensitive"], recentTypes: ["app", "document"], placements: ["home", "launcher"], maxFavorites: 3, maxPinnedPerPlacement: 2, maxRecent: 4, recentMaxAgeDays: 30 };
const target = (key: string, type = "app"): PersonalizationTarget => ({ type, key });
const favorite = (key = "a", type = "app"): Favorite => ({ ...scope, kind: "favorite", target: target(key, type), createdAt: now - 100, version: 1 });
const pin = (key = "a", displayOrder = 0, placement = "home"): Pinned => ({ ...scope, kind: "pinned", target: target(key), createdAt: now - 100, version: 1, placement, displayOrder });
const recent = (key = "a", type = "app", lastAccessedAt = now - 100): Recent => ({ ...scope, kind: "recent", target: target(key, type), lastAccessedAt });
const allow: PersonalizationResolver = async (_s, targets) => targets.map(t => ({ target: t, status: "authorized", label: "Current " + t.key }));
const failed = { status: "unavailable", items: [] };

test("#292 policy and reference strict shape, bounded identifiers, explicit allowlists", () => {
  assert.deepEqual(validatePersonalizationTarget(target("view-123", "saved_view"), policy), target("view-123", "saved_view"));
  for (const value of [null, { ...policy, maxFavorites: 0 }, { ...policy, recentMaxAgeDays: 366 }, { ...policy, recentTypes: ["unknown"] }, { ...policy, targetTypes: ["app", "app"] }, { ...policy, maxPinnedPerPlacement: 100, maxFavorites: 100 }, { ...policy, extra: true }]) assert.throws(() => validatePersonalizationPolicy(value));
  for (const value of [target("https://example.com"), target("raw search"), target("x\n"), target("x", "unknown"), target("x".repeat(129)), { ...target("x"), label: "private" }, Object.create(target("x"))]) assert.throws(() => validatePersonalizationTarget(value, policy));
  assert.equal(canRecordRecent(target("x", "sensitive"), policy), false);
  assert.equal(canRecordRecent(target("x", "document"), policy), true);
});
test("#292 records keep distinct semantics and reject foreign scopes, duplicates and unsafe state", () => {
  assert.equal(validatePersonalizationRecords([favorite(), pin(), recent(), pin("a", 0, "launcher")], scope, policy, now).length, 4);
  for (const records of [[{ ...favorite(), userId: "user-b" }], [{ ...favorite(), environment: "production" }], [favorite(), favorite()], [pin("a"), pin("b")], [pin("a", 1)], [pin("a", 0, "unknown")], [recent("a", "app", now + 1)], [{ ...favorite(), version: 0 }], [{ ...favorite(), rawQuery: "private" }], [favorite("a"), favorite("b"), favorite("c"), favorite("d")], [recent(), recent()], [recent('a'), recent('b'), recent('c'), recent('d'), recent('e')], [null], new Array(1)]) {
    assert.throws(() => validatePersonalizationRecords(records, scope, policy, now));
  }
});
test("#292 one batch deduplicates across semantics, filters sensitive/expired history and orders deterministically", async () => {
  let calls = 0;
  const result = await resolvePersonalization(scope, policy, [recent("expired", "app", now - 30 * day - 1), recent("sensitive", "sensitive"), pin("b", 1), favorite("b"), recent("a"), pin("a"), favorite("a"), recent("cutoff", "document", now - 30 * day)], now,
    async (s, targets) => {
      calls++;
      assert.deepEqual(s, scope);
      assert.deepEqual(targets.map(t => t.key).sort(), ["a", "b", "cutoff"]);
      return allow(s, targets);
    });
  assert.equal(calls, 1);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.items.map(i => [i.kind, i.target.key]), [["favorite", "a"], ["favorite", "b"], ["pinned", "a"], ["pinned", "b"], ["recent", "a"], ["recent", "cutoff"]]);
  assert.equal(JSON.stringify(result).includes("user-a"), false);
});
test("#292 current permission loss/deletion omits references and metadata, without cached authorization", async () => {
  const input = [favorite("a"), favorite("b"), pin("c")];
  assert.equal((await resolvePersonalization(scope, policy, input, now, allow)).items.length, 3);
  const result = await resolvePersonalization(scope, policy, input, now, async (_s, ts) => ts.map(t =>
    t.key === "a" ? { target: t, status: "denied" } : t.key === "b" ? { target: t, status: "deleted" } : { target: t, status: "authorized", label: "Renamed" }));
  assert.deepEqual(result, { status: "ready", items: [{ kind: "pinned", target: target("c"), label: "Renamed", placement: "home", displayOrder: 0 }] });
  assert.equal(input.length, 3);
});
test("#292 empty is distinct from unavailable, invalid scope never reaches provider", async () => {
  let calls = 0;
  const resolver: PersonalizationResolver = async () => { calls++; throw Error("private failure"); };
  assert.deepEqual(await resolvePersonalization(scope, policy, [], now, resolver), { status: "ready", items: [] });
  assert.deepEqual(await resolvePersonalization(scope, policy, [recent("s", "sensitive")], now, resolver), { status: "ready", items: [] });
  assert.deepEqual(await resolvePersonalization(scope, policy, [{ ...favorite(), userId: "foreign" }], now, resolver), failed);
  assert.equal(calls, 0);
  assert.deepEqual(await resolvePersonalization(scope, policy, [favorite()], now, resolver), failed);
  assert.equal(calls, 1);
});
test("#292 missing, duplicate, wrong, unknown, malformed and unavailable observations fail closed", async () => {
  const input = [favorite("a"), favorite("b")];
  const good = { target: target("a"), status: "authorized", label: "allowed" };
  for (const response of [[], [good, good], [good, { ...good, target: target("foreign") }], [good, { target: target("b"), status: "unknown" }], [good, { target: target("b"), status: "unavailable" }], [good, { target: target("b"), status: "denied", label: "secret" }], [good, { target: target("b"), status: "authorized", label: "" }], [good, { target: target("b"), status: "authorized", label: "a\n" }], [good, null]]) {
    const resolver = (async () => response) as unknown as PersonalizationResolver;
    assert.deepEqual(await resolvePersonalization(scope, policy, input, now, resolver), failed);
  }
});
test("#292 immutable batch snapshot prevents asynchronous caller mutation of identity/policy/records", async () => {
  const mutable = { ...scope };
  const input = [favorite("a")];
  const result = await resolvePersonalization(mutable, policy, input, now, async (s, ts) => {
    mutable.userId = "changed";
    input[0] = favorite("changed");
    assert.equal(s.userId, "user-a");
    assert.equal(Object.isFrozen(ts), true);
    assert.equal(Object.isFrozen(ts[0]), true);
    return allow(s, ts);
  });
  assert.deepEqual(result, { status: "ready", items: [{ kind: "favorite", target: target("a"), label: "Current a" }] });
});
test("#292 placement CAS plan enforces exact permutation, scope and contiguous order", () => {
  const current: PinnedPlacement = { ...scope, placement: "home", version: 2, items: [pin("a"), pin("b", 1)] };
  const next = planPinnedReorder(scope, policy, now, current, 2, [target("b"), target("a")]);
  assert.equal(next.version, 3);
  assert.deepEqual(next.items.map(r => [r.target.key, r.displayOrder, r.version]), [["b", 0, 2], ["a", 1, 2]]);
  assert.equal(current.items[0].displayOrder, 0);
  assert.throws(() => planPinnedReorder(scope, policy, now, current, 1, [target("a"), target("b")]), /version_conflict/);
  for (const ordered of [[target("a")], [target("a"), target("a")], [target("a"), target("x")]]) assert.throws(() => planPinnedReorder(scope, policy, now, current, 2, ordered));
  assert.throws(() => planPinnedReorder(scope, policy, now, { ...current, environment: "production" }, 2, [target("a"), target("b")]));
});
