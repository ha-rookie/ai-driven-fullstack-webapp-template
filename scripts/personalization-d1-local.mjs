/** Actual isolated local workerd D1; no persistent or remote bindings. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getPlatformProxy } from "wrangler";

const scratch=mkdtempSync(join(tmpdir(),"personalization-d1-"));
let proxy;
try{
  execFileSync(process.execPath,[resolve("node_modules/typescript/bin/tsc"),"src/worker/d1-personalization-store.ts","--outDir",scratch,"--rootDir","src","--target","ES2023","--module","CommonJS","--moduleResolution","Node","--types","node,@cloudflare/workers-types","--strict","--skipLibCheck"],{stdio:"inherit"});
  writeFileSync(join(scratch,"package.json"),'{"type":"commonjs"}');
  const {D1PersonalizationStore}=createRequire(import.meta.url)(join(scratch,"worker/d1-personalization-store.js"));
  proxy=await getPlatformProxy({configPath:resolve("wrangler.jsonc"),persist:false,remoteBindings:false});
  const db=proxy.env.DB;
  assert.ok(db&&typeof db.batch==="function");
  for(const name of ["0002_auth_foundation","0040_personalization"]){
    for(const stmt of readFileSync(resolve("migrations",name+".sql"),"utf8").split(";").map(x=>x.trim()).filter(Boolean))await db.prepare(stmt).run();
  }
  for(const id of ["a","b"])await db.prepare("INSERT INTO users(id,created_at,updated_at) VALUES(?,?,?)").bind(id,"fixture","fixture").run();
  const scope={userId:"a",environment:"test"},policy={targetTypes:["app","sensitive"],recentTypes:["app"],placements:["home"],maxFavorites:2,maxPinnedPerPlacement:2,maxRecent:2,recentMaxAgeDays:30};
  const t=key=>({type:"app",key});let now=2_000_000_000_000;
  const make=(s=scope)=>new D1PersonalizationStore(db,s,policy,()=>now);
  const a=make(),b=make({...scope,userId:"b"}),prod=make({...scope,environment:"production"});
  const duplicates=await Promise.all([a.addFavorite(t("a")),make().addFavorite(t("a"))]);
  assert.deepEqual(duplicates.sort(),["added","already_present"]);
  const cap=await Promise.all([a.addFavorite(t("b")),make().addFavorite(t("c"))]);
  assert.deepEqual(cap.sort(),["added","limit"]);
  assert.equal((await a.listRecords()).length,2);
  assert.deepEqual(await b.listRecords(),[]);assert.deepEqual(await prod.listRecords(),[]);
  await a.pin("home",t("x"),0);await a.pin("home",t("y"),1);
  const pins=await Promise.allSettled([a.reorderPinned("home",[t("y"),t("x")],2),make().reorderPinned("home",[t("x"),t("y")],2)]);
  assert.equal(pins.filter(x=>x.status==="fulfilled").length,1);
  assert.equal((await make().getPinned("home")).version,3);
  await assert.rejects(a.unpin("home",t("x"),2),/version_conflict/);
  await a.recordRecent(t("x"));now++;await a.recordRecent(t("y"));now++;
  await a.recordRecent(t("z"));assert.deepEqual((await a.listRecords()).filter(x=>x.kind==="recent").map(x=>x.target.key),["z","y"]);
  await db.prepare("CREATE TRIGGER fail_personalization_prune BEFORE DELETE ON personalization_recents BEGIN SELECT RAISE(ABORT,'fixture rollback'); END").run();
  now++;await assert.rejects(a.recordRecent(t("rollback")));
  const leaked=await db.prepare("SELECT target_key FROM personalization_recents WHERE target_key=?").bind("rollback").first();
  assert.equal(leaked,null);
  assert.deepEqual((await a.listRecords()).filter(x=>x.kind==="recent").map(x=>x.target.key),["z","y"]);
  await db.prepare("DROP TRIGGER fail_personalization_prune").run();
  now+=30*86_400_000+1;await a.pruneRecent();
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM personalization_recents").first()).n,0);
  console.log("[personalization-local-d1] concurrent favorite cap/duplicate, placement CAS, retention and batch rollback PASS (actual isolated local binding)");
}finally{if(proxy)await proxy.dispose();rmSync(scratch,{recursive:true,force:true});}
