import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { D1PersonalizationStore } from "../src/worker/d1-personalization-store";
import type { PersonalizationPolicy, PersonalizationScope } from "../src/shared/personalization";

const policy: PersonalizationPolicy={targetTypes:["app","document","saved_view","sensitive"],recentTypes:["app","document"],placements:["home","launcher"],maxFavorites:2,maxPinnedPerPlacement:2,maxRecent:2,recentMaxAgeDays:30};
const scope: PersonalizationScope={userId:"a",environment:"local"};
const target=(key:string,type="app")=>({type,key});
const day=86_400_000;
function setup(){
  const sqlite=new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON;CREATE TABLE users(id TEXT PRIMARY KEY);INSERT INTO users VALUES('a'),('b');");
  sqlite.exec(readFileSync("migrations/0040_personalization.sql","utf8"));
  type Bound={execute:()=>{success:boolean;results:unknown[];meta:{changes:number}}};
  const db={
    prepare(sql:string){
      const stmt=sqlite.prepare(sql);
      return {bind(...args:SQLInputValue[]){
        const execute=()=>{
          if(/^SELECT\b/i.test(sql))return {success:true,results:stmt.all(...args),meta:{changes:0}};
          return {success:true,results:[],meta:{changes:Number(stmt.run(...args).changes)}};
        };
        return {execute,first:async()=>stmt.get(...args)??null,run:async()=>execute()};
      }};
    },
    async batch(statements:Bound[]){
      sqlite.exec("BEGIN");
      try{const r=statements.map(s=>s.execute());sqlite.exec("COMMIT");return r;}
      catch(e){sqlite.exec("ROLLBACK");throw e;}
    },
  } as unknown as D1Database;
  let now=2_000_000_000_000;
  const make=(s=scope,p=policy)=>new D1PersonalizationStore(db,s,p,()=>now);
  return {sqlite,make,setNow:(n:number)=>{now=n;},getNow:()=>now};
}
test("#292 D1 favorites concurrent cap, duplicate, owner/environment isolation and cascade",async()=>{
  const f=setup();try{
    const a=f.make(),b=f.make({...scope,userId:"b"}),prod=f.make({...scope,environment:"production"});
    const outcomes=await Promise.all([a.addFavorite(target("x")),a.addFavorite(target("y")),a.addFavorite(target("z"))]);
    assert.equal(outcomes.filter(x=>x==="added").length,2);assert.equal(outcomes.filter(x=>x==="limit").length,1);
    assert.equal(await a.addFavorite(target("x")),"already_present");
    assert.equal((await f.make().listRecords()).length,2);
    assert.deepEqual(await b.listRecords(),[]);assert.deepEqual(await prod.listRecords(),[]);
    assert.equal(await b.removeFavorite(target("x")),false);
    assert.equal(await prod.addFavorite(target("x")),"added");
    assert.equal(await a.removeFavorite(target("x")),true);assert.equal(await a.removeFavorite(target("x")),false);
    assert.equal(await a.addFavorite(target("z")),"added");
    await a.pin("home",target("z"),0);
    await a.recordRecent(target("z"));
    await prod.pin("home",target("x"),0);
    await prod.recordRecent(target("x"));
    assert.deepEqual(await b.listRecords(),[]);
    f.sqlite.prepare("DELETE FROM users WHERE id=?").run("a");
    assert.equal((await a.getPinned("home")).version,0);
    assert.equal((await prod.getPinned("home")).version,0);
    assert.equal((await a.listRecords()).length,0);assert.equal((await prod.listRecords()).length,0);
  }finally{f.sqlite.close();}
});
test("#292 D1 pinned placement CAS, independent placement, exact reorder and empty anti-ABA",async()=>{
  const f=setup();try{
    const a=f.make(),b=f.make({...scope,userId:"b"});
    const first=await a.pin("home",target("x"),0);assert.equal(first.version,1);
    await assert.rejects(a.pin("home",target("y"),0),/version_conflict/);
    const second=await a.pin("home",target("y"),1);assert.equal(second.version,2);
    await assert.rejects(a.pin("home",target("z"),2),/limit/);
    await assert.rejects(a.reorderPinned("home",[target("y"),target("z")],2));
    const outcomes=await Promise.allSettled([a.reorderPinned("home",[target("y"),target("x")],2),f.make().reorderPinned("home",[target("x"),target("y")],2)]);
    assert.equal(outcomes.filter(x=>x.status==="fulfilled").length,1);
    assert.equal((await a.getPinned("home")).version,3);
    assert.equal((await b.getPinned("home")).version,0);
    assert.equal((await a.pin("launcher",target("x"),0)).version,1);
    const p=await a.unpin("home",target("x"),3);assert.equal(p.items[0].displayOrder,0);
    const empty=await a.unpin("home",target("y"),4);assert.equal(empty.version,5);assert.deepEqual(empty.items,[]);
    await assert.rejects(a.pin("home",target("x"),0),/version_conflict/);
    assert.equal((await a.pin("home",target("x"),5)).version,6);
  }finally{f.sqlite.close();}
});
test("#292 D1 recent bounded dedup, monotonic clock, expiry, policy pruning and privacy",async()=>{
  const f=setup();try{
    const a=f.make(),n=f.getNow();await a.recordRecent(target("a"));
    f.setNow(n+1);await a.recordRecent(target("b","document"));
    f.setNow(n+2);await a.recordRecent(target("c"));
    f.setNow(n+1);await a.recordRecent(target("c"));f.setNow(n+2);
    const records=await a.listRecords();assert.deepEqual(records.map(r=>r.target.key),["c","b"]);
    const c=records[0];assert.equal(c.kind==="recent"&&c.lastAccessedAt,n+2);
    await assert.rejects(a.recordRecent(target("secret","sensitive")),/excluded/);
    const restricted=f.make(scope,{...policy,recentTypes:["app"]});
    assert.deepEqual((await restricted.listRecords()).map(r=>r.target.key),["c"]);
    await restricted.pruneRecent();
    assert.deepEqual((await a.listRecords()).map(r=>r.target.key),["c"]);
    f.setNow(n+30*day+3);assert.deepEqual(await a.listRecords(),[]);
    await a.pruneRecent();assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM personalization_recents").get()?.n,0);
  }finally{f.sqlite.close();}
});
test("#292 D1 malformed input, corrupt placement, failed prune batch and FK constraint fail closed",async()=>{
  const f=setup();try{
    const a=f.make();await assert.rejects(a.addFavorite(target("https://example.com")));
    await assert.rejects(a.pin("unknown",target("a"),0));
    await assert.rejects(a.addFavorite({...target("a"),label:"private"} as never));
    await assert.rejects(f.make({...scope,userId:"missing"}).addFavorite(target("a")));
    await a.pin("home",target("a"),0);
    f.sqlite.exec("UPDATE personalization_pinned_placements SET items_json='[{}]'");
    await assert.rejects(a.getPinned("home"));await assert.rejects(a.listRecords());
    await a.recordRecent(target("a"));
    f.setNow(f.getNow()+1);
    f.sqlite.exec("CREATE TRIGGER fail_prune BEFORE DELETE ON personalization_recents BEGIN SELECT RAISE(ABORT,'fixture rollback'); END;");
    await a.recordRecent(target("b"));
    await assert.rejects(a.recordRecent(target("c")));
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM personalization_recents WHERE target_key='c'").get()?.n,0);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM personalization_recents").get()?.n,2);
  }finally{f.sqlite.close();}
});
