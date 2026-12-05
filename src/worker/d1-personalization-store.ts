import {
  validatePersonalizationScope, validatePersonalizationPolicy, validatePersonalizationTarget,
  validatePersonalizationRecords, planPinnedReorder, canRecordRecent,
  type PersonalizationScope, type PersonalizationPolicy, type PersonalizationTarget,
  type PersonalizationStore, type PersonalizationRecord, type Pinned, type PinnedPlacement,
} from "../shared/personalization";

interface FavoriteRow { target_type: string; target_key: string; created_at: number; version: number }
interface RecentRow { target_type: string; target_key: string; last_accessed_at: number }
interface PlacementRow { placement: string; version: number; items_json: string }
const same = (a: PersonalizationTarget, b: PersonalizationTarget) => a.type === b.type && a.key === b.key;
const nextVersion = (v: number): number => {
  if (!Number.isSafeInteger(v) || v < 0 || v >= Number.MAX_SAFE_INTEGER) throw new TypeError("Invalid personalization version");
  return v + 1;
};
function expectResults(results: D1Result[], count: number): void {
  if (results.length !== count || results.some(r => r.success !== true)) throw new Error("Personalization storage unavailable");
}
const assertChanged = (r: D1Result): void => {
  if (r.success !== true) throw new Error("Personalization storage unavailable");
  if (r.meta.changes !== 1) throw new Error("version_conflict");
};
const DAY = 86_400_000;

/** Trusted server internal adapter. Authentication, current target authorization and
 * operation mode belong to the caller. Do not expose listRecords() directly. */
export class D1PersonalizationStore implements PersonalizationStore {
  private readonly scope: PersonalizationScope;
  private readonly policy: PersonalizationPolicy;
  constructor(private readonly db: D1Database, scope: PersonalizationScope, policy: PersonalizationPolicy,
    private readonly clock: () => number = Date.now) {
    this.scope = validatePersonalizationScope(scope);
    this.policy = validatePersonalizationPolicy(policy);
  }
  private now(): number {
    const n = this.clock();
    if (!Number.isSafeInteger(n) || n <= 0) throw new TypeError("Invalid personalization clock");
    return n;
  }
  private owner(): [string, string] { return [this.scope.environment, this.scope.userId]; }
  private target(t: unknown): PersonalizationTarget { return validatePersonalizationTarget(t, this.policy); }
  private placement(p: string): string {
    if (!this.policy.placements.includes(p)) throw new TypeError("Invalid personalization placement");
    return p;
  }
  private decodePlacement(row: PlacementRow, now: number): PinnedPlacement {
    const placement = this.placement(row.placement);
    if (!Number.isSafeInteger(row.version) || row.version < 1 || typeof row.items_json !== "string" || row.items_json.length > 65536) throw new Error("Invalid stored placement");
    const raw: unknown = JSON.parse(row.items_json);
    if (!Array.isArray(raw)) throw new Error("Invalid stored placement");
    const items = raw.map((item: unknown) => {
      if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).length !== 4 ||
          !["target","createdAt","version","displayOrder"].every(k => Object.hasOwn(item,k))) throw new Error("Invalid stored pin");
      return { ...item, ...this.scope, kind:"pinned", placement };
    });
    const validated = validatePersonalizationRecords(items, this.scope, this.policy, now) as readonly Pinned[];
    return { ...this.scope, placement, version:row.version, items:[...validated].sort((a,b)=>a.displayOrder-b.displayOrder) };
  }
  async listRecords(): Promise<readonly PersonalizationRecord[]> {
    return (await this.readSnapshot()).records;
  }
  /** Placement versions and records are observed in the same D1 batch. */
  async readSnapshot(): Promise<{records: readonly PersonalizationRecord[]; placementVersions: Readonly<Record<string,number>>; observedAt:number}> {
    const now = this.now(), owner = this.owner(), types = this.policy.recentTypes;
    const typePredicate = types.length ? "target_type IN ("+types.map(()=>"?").join(",")+")" : "0";
    const result = await this.db.batch([
      this.db.prepare("SELECT target_type,target_key,created_at,version FROM personalization_favorites WHERE environment=? AND user_id=? ORDER BY created_at DESC,target_type,target_key LIMIT ?").bind(...owner,this.policy.maxFavorites+1),
      this.db.prepare("SELECT placement,version,items_json FROM personalization_pinned_placements WHERE environment=? AND user_id=? ORDER BY placement LIMIT 17").bind(...owner),
      this.db.prepare("SELECT target_type,target_key,last_accessed_at FROM personalization_recents WHERE environment=? AND user_id=? AND last_accessed_at>=? AND "+typePredicate+" ORDER BY last_accessed_at DESC,target_type,target_key LIMIT ?").bind(...owner,now-this.policy.recentMaxAgeDays*DAY,...types,this.policy.maxRecent),
    ]);
    expectResults(result,3);
    const favorites = (result[0].results as FavoriteRow[]).map(r=>({...this.scope,kind:"favorite" as const,target:{type:r.target_type,key:r.target_key},createdAt:r.created_at,version:r.version}));
    const placements = result[1].results as PlacementRow[];
    if (placements.length>this.policy.placements.length) throw new Error("Invalid stored placements");
    const decoded = placements.map(r=>this.decodePlacement(r,now));
    const versions = Object.fromEntries(this.policy.placements.map(p=>[p,0]));
    for(const placement of decoded) versions[placement.placement]=placement.version;
    const pins = decoded.flatMap(r=>r.items);
    const recents = (result[2].results as RecentRow[]).map(r=>({...this.scope,kind:"recent" as const,target:{type:r.target_type,key:r.target_key},lastAccessedAt:r.last_accessed_at}));
    return {records:validatePersonalizationRecords([...favorites,...pins,...recents],this.scope,this.policy,now),placementVersions:Object.freeze(versions),observedAt:now};
  }
  async addFavorite(input: PersonalizationTarget): Promise<"added"|"already_present"|"limit"> {
    const t=this.target(input), owner=this.owner(), now=this.now();
    const r=await this.db.batch([
      this.db.prepare("INSERT INTO personalization_favorites(environment,user_id,target_type,target_key,created_at,version) SELECT ?,?,?,?,?,1 WHERE (SELECT COUNT(*) FROM personalization_favorites WHERE environment=? AND user_id=?) < ? ON CONFLICT(environment,user_id,target_type,target_key) DO NOTHING").bind(...owner,t.type,t.key,now,...owner,this.policy.maxFavorites),
      this.db.prepare("SELECT 1 AS present FROM personalization_favorites WHERE environment=? AND user_id=? AND target_type=? AND target_key=?").bind(...owner,t.type,t.key),
    ]);
    expectResults(r,2);
    if (r[0].meta.changes===1 && r[1].results.length===1) return "added";
    if (r[0].meta.changes!==0 || r[1].results.length>1) throw new Error("Invalid favorite result");
    return r[1].results.length===1 ? "already_present" : "limit";
  }
  async removeFavorite(input: PersonalizationTarget): Promise<boolean> {
    const t=this.target(input);
    const r=await this.db.prepare("DELETE FROM personalization_favorites WHERE environment=? AND user_id=? AND target_type=? AND target_key=?").bind(...this.owner(),t.type,t.key).run();
    if(r.success!==true || ![0,1].includes(r.meta.changes)) throw new Error("Invalid favorite result");
    return r.meta.changes===1;
  }
  async getPinned(input: string): Promise<PinnedPlacement> {
    const placement=this.placement(input), now=this.now();
    const row=await this.db.prepare("SELECT placement,version,items_json FROM personalization_pinned_placements WHERE environment=? AND user_id=? AND placement=?").bind(...this.owner(),placement).first<PlacementRow>();
    if(!row)return {...this.scope,placement,version:0,items:[]};
    if(row.placement!==placement)throw new Error("Invalid stored placement");
    return this.decodePlacement(row,now);
  }
  private async readExpected(placement: string, expected: number): Promise<PinnedPlacement> {
    nextVersion(expected);
    const current=await this.getPinned(placement);
    if(current.version!==expected)throw new Error("version_conflict");
    return current;
  }
  private async writePlacement(current: PinnedPlacement, items: readonly Pinned[], now: number): Promise<PinnedPlacement> {
    const version=nextVersion(current.version);
    const checked=validatePersonalizationRecords(items,this.scope,this.policy,now) as readonly Pinned[];
    if(checked.some(r=>r.kind!=="pinned" || r.placement!==current.placement))throw new Error("Invalid placement");
    const json=JSON.stringify(checked.map(r=>({target:r.target,createdAt:r.createdAt,version:r.version,displayOrder:r.displayOrder})));
    if(json.length>65536)throw new Error("Invalid placement size");
    const r=current.version===0
      ? await this.db.prepare("INSERT INTO personalization_pinned_placements(environment,user_id,placement,version,items_json) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING").bind(...this.owner(),current.placement,version,json).run()
      : await this.db.prepare("UPDATE personalization_pinned_placements SET version=?,items_json=? WHERE environment=? AND user_id=? AND placement=? AND version=?").bind(version,json,...this.owner(),current.placement,current.version).run();
    assertChanged(r);
    return {...this.scope,placement:current.placement,version,items:checked};
  }
  async pin(placement: string, input: PersonalizationTarget, expectedVersion: number): Promise<PinnedPlacement> {
    const t=this.target(input), now=this.now(), current=await this.readExpected(placement,expectedVersion);
    if(current.items.some(r=>same(r.target,t)))return current;
    if(current.items.length>=this.policy.maxPinnedPerPlacement)throw new Error("limit");
    return this.writePlacement(current,[...current.items,{...this.scope,kind:"pinned",placement:current.placement,target:t,createdAt:now,version:1,displayOrder:current.items.length}],now);
  }
  async unpin(placement: string, input: PersonalizationTarget, expectedVersion: number): Promise<PinnedPlacement> {
    const t=this.target(input), now=this.now(), current=await this.readExpected(placement,expectedVersion);
    if(!current.items.some(r=>same(r.target,t)))return current;
    const items=current.items.filter(r=>!same(r.target,t)).map((r,i)=>({...r,displayOrder:i,version:r.displayOrder===i?r.version:nextVersion(r.version)}));
    return this.writePlacement(current,items,now);
  }
  async reorderPinned(placement: string, targets: readonly PersonalizationTarget[], expectedVersion: number): Promise<PinnedPlacement> {
    const now=this.now();
    if(!Array.isArray(targets)||targets.length>this.policy.maxPinnedPerPlacement)throw new TypeError("Invalid reorder");
    const snapshot=Array.from(targets,t=>this.target(t));
    const current=await this.readExpected(placement,expectedVersion);
    const plan=planPinnedReorder(this.scope,this.policy,now,current,expectedVersion,snapshot);
    return this.writePlacement(current,plan.items,now);
  }
  private pruneStatements(now: number): D1PreparedStatement[] {
    const types=this.policy.recentTypes, owner=this.owner();
    const disallowed=types.length ? "target_type NOT IN ("+types.map(()=>"?").join(",")+")" : "1";
    return [
      this.db.prepare("DELETE FROM personalization_recents WHERE environment=? AND user_id=? AND (last_accessed_at<? OR "+disallowed+")").bind(...owner,now-this.policy.recentMaxAgeDays*DAY,...types),
      this.db.prepare("DELETE FROM personalization_recents WHERE environment=? AND user_id=? AND rowid IN (SELECT rowid FROM personalization_recents WHERE environment=? AND user_id=? ORDER BY last_accessed_at DESC,target_type,target_key LIMIT -1 OFFSET ?)").bind(...owner,...owner,this.policy.maxRecent),
    ];
  }
  async recordRecent(input: PersonalizationTarget): Promise<void> {
    const t=this.target(input), now=this.now();
    if(!canRecordRecent(t,this.policy))throw new TypeError("Recent target excluded");
    const results=await this.db.batch([
      this.db.prepare("INSERT INTO personalization_recents(environment,user_id,target_type,target_key,last_accessed_at) VALUES(?,?,?,?,?) ON CONFLICT(environment,user_id,target_type,target_key) DO UPDATE SET last_accessed_at=MAX(last_accessed_at,excluded.last_accessed_at)").bind(...this.owner(),t.type,t.key,now),
      ...this.pruneStatements(now),
    ]);
    expectResults(results,3);
  }
  async pruneRecent(): Promise<void> {
    expectResults(await this.db.batch(this.pruneStatements(this.now())),2);
  }
}
