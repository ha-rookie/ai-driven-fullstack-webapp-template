// Offline admission only: the caller must independently authenticate every observation.
function validId(v) { return Number.isSafeInteger(v) && v > 0; }
function exactRequest(q) {
  const fields = ["version","requestId","repositoryId","ref","targetSha","environment","expiresAt"];
  return q !== null && typeof q === "object" && !Array.isArray(q) &&
    Object.keys(q).length === fields.length && fields.every(k => Object.hasOwn(q,k)) &&
    q.version === 1 && typeof q.requestId === "string" && /^[a-f0-9]{32}$/.test(q.requestId) &&
    validId(q.repositoryId) && q.ref === "refs/heads/main" &&
    typeof q.targetSha === "string" && /^[a-f0-9]{40}$/.test(q.targetSha) &&
    ["preview","production"].includes(q.environment) && Number.isSafeInteger(q.expiresAt);
}
export async function admitDeployRequest(q, policy, observed, claim, now) {
  const deny = reason => ({admitted:false, reason});
  const fresh = t => Number.isSafeInteger(t) && t <= now && now - t <= 60_000;
  const boundedExpiry = t => Number.isSafeInteger(t) && t > now && t - now <= 900_000;
  try {
    if (!Number.isSafeInteger(now) || now <= 0 || !exactRequest(q)) return deny("malformed");
    if (!boundedExpiry(q.expiresAt)) return deny("request-expiry");
    if (!validId(policy?.repositoryId) || q.repositoryId !== policy.repositoryId ||
        !Array.isArray(policy.requesterIds) || !Array.isArray(policy.approverIds) ||
        !policy.requesterIds.every(validId) || !policy.approverIds.every(validId) ||
        policy.requesterIds.some(id => policy.approverIds.includes(id))) return deny("policy");
    const e = observed?.event;
    if (e?.authenticated !== true || e.type !== "issue_comment.created" ||
        !validId(e.actorId) || !policy.requesterIds.includes(e.actorId) ||
        e.repositoryId !== q.repositoryId || e.requestId !== q.requestId ||
        !fresh(e.observedAt)) return deny("event");
    const a = observed.approval;
    if (a?.verified !== true || a.revoked !== false || a.intent !== "deploy" ||
        !validId(a.approverId) || a.approverId === e.actorId ||
        !policy.approverIds.includes(a.approverId) || !validId(a.approvalId) ||
        a.repositoryId !== q.repositoryId || a.requestId !== q.requestId ||
        a.ref !== q.ref || a.targetSha !== q.targetSha || a.environment !== q.environment ||
        !boundedExpiry(a.expiresAt) || a.expiresAt < q.expiresAt ||
        !fresh(a.observedAt)) return deny("approval");
    const s = observed.release;
    if (s?.verified !== true || s.repositoryId !== q.repositoryId ||
        s.ref !== q.ref || s.mainSha !== q.targetSha || s.ciSha !== q.targetSha ||
        s.reviewSha !== q.targetSha || s.requiredCiPassed !== true ||
        s.independentReviewPassed !== true || !fresh(s.observedAt)) return deny("release-evidence");
    const p = observed.protection;
    if (p?.verified !== true || p.repositoryId !== q.repositoryId ||
        p.environment !== q.environment || p.requiredReviewers !== true ||
        p.noBypass !== true || p.selfReviewPrevented !== true ||
        !fresh(p.observedAt)) return deny("environment");
    if (typeof claim !== "function") return deny("replay-store");
    // This adapter MUST atomically consume both unique keys in durable storage.
    const claimed = await claim({repositoryId:q.repositoryId,requestId:q.requestId,approvalId:a.approvalId});
    if (claimed !== true) return deny("replay");
    return {admitted:true, reason:"offline-admission-only"};
  } catch {
    return deny("evidence-or-store-error");
  }
}
async function selfTest() {
  const now = 1_000_000;
  const q = {version:1,requestId:"a".repeat(32),repositoryId:11,ref:"refs/heads/main",targetSha:"b".repeat(40),environment:"preview",expiresAt:now+30_000};
  const policy = {repositoryId:11,requesterIds:[22],approverIds:[33]};
  const observed = {event:{authenticated:true,type:"issue_comment.created",actorId:22,repositoryId:11,requestId:q.requestId,observedAt:now},
    approval:{verified:true,revoked:false,intent:"deploy",approvalId:44,approverId:33,repositoryId:11,requestId:q.requestId,ref:q.ref,targetSha:q.targetSha,environment:q.environment,expiresAt:now+30_000,observedAt:now},
    release:{verified:true,repositoryId:11,ref:q.ref,mainSha:q.targetSha,ciSha:q.targetSha,reviewSha:q.targetSha,requiredCiPassed:true,independentReviewPassed:true,observedAt:now},
    protection:{verified:true,repositoryId:11,environment:q.environment,requiredReviewers:true,noBypass:true,selfReviewPrevented:true,observedAt:now}};
  let count = 0;
  const check = (actual, expected) => {if(actual !== expected) throw new Error("gateway self-test failure: "+String(actual)+" expected "+String(expected)); count++;};
  const store = () => {
    const keys = new Set();
    return async ({repositoryId,requestId,approvalId}) => {
      const a = repositoryId+":request:"+requestId, b = repositoryId+":approval:"+approvalId;
      if(keys.has(a)||keys.has(b)) return false;
      keys.add(a); keys.add(b); return true;
    };
  };
  const verify = (req=q, evidence=observed, p=policy, claim=store()) => admitDeployRequest(req,p,evidence,claim,now);
  check((await verify()).admitted,true);
  const prod = {...q,environment:"production"};
  check((await verify(prod,{...observed,approval:{...observed.approval,environment:"production"},protection:{...observed.protection,environment:"production"}})).admitted,true);
  for (const req of [null,{}, {...q,extra:true},{...q,version:2},{...q,targetSha:"main"},{...q,targetSha:"C".repeat(40)},{...q,ref:"refs/heads/feature"},{...q,repositoryId:12},{...q,environment:"test"},{...q,expiresAt:now},{...q,expiresAt:now+900001},{...q,requestId:"x"},{...q,expiresAt:"1030000"}]) check((await verify(req)).admitted,false);
  for (const [section, changes] of [
    ["event",{authenticated:false}],["event",{actorId:99}],["event",{type:"issue_comment.edited"}],["event",{repositoryId:12}],["event",{requestId:"c".repeat(32)}],["event",{observedAt:now-60001}],
    ["approval",{verified:false}],["approval",{revoked:true}],["approval",{intent:"review"}],["approval",{approverId:22}],["approval",{approvalId:null}],["approval",{requestId:"c".repeat(32)}],["approval",{repositoryId:12}],["approval",{ref:"refs/heads/other"}],["approval",{targetSha:"c".repeat(40)}],["approval",{environment:"production"}],["approval",{expiresAt:now}],["approval",{expiresAt:now+1}],["approval",{observedAt:now+1}],
    ["release",{mainSha:"c".repeat(40)}],["release",{ciSha:"c".repeat(40)}],["release",{reviewSha:"c".repeat(40)}],["release",{requiredCiPassed:false}],["release",{independentReviewPassed:false}],["release",{verified:false}],["release",{observedAt:now-60001}],
    ["protection",{verified:false}],["protection",{environment:"production"}],["protection",{requiredReviewers:false}],["protection",{noBypass:false}],["protection",{selfReviewPrevented:false}],["protection",{observedAt:now-60001}]
  ]) check((await verify(q,{...observed,[section]:{...observed[section],...changes}})).admitted,false);
  for(const section of Object.keys(observed)) check((await verify(q,{...observed,[section]:undefined})).admitted,false);
  check((await verify(q,observed,{...policy,approverIds:[22,33]})).admitted,false);
  check((await verify(q,observed,policy,async()=>{throw new Error("store unavailable");})).admitted,false);
  check((await verify(q,observed,policy,async()=>1)).admitted,false);
  let called=0;
  check((await verify({...q,expiresAt:now},observed,policy,async()=>{called++;return true;})).admitted,false);
  check(called,0);
  const shared=store();
  const results=await Promise.all([verify(q,observed,policy,shared),verify(q,observed,policy,shared)]);
  check(results.filter(x=>x.admitted).length,1);
  check((await verify(q,{...observed,approval:{...observed.approval,approvalId:45}},policy,shared)).admitted,false);
  const changed={...q,requestId:"c".repeat(32)};
  check((await verify(changed,{...observed,event:{...observed.event,requestId:changed.requestId},approval:{...observed.approval,requestId:changed.requestId}},policy,shared)).admitted,false);
  return count;
}

if (process.argv.includes("--self-test")) {
  const count = await selfTest();
  console.log(`[deploy-request-gateway] ${count} assertions PASS (offline fixtures only)`);
}
