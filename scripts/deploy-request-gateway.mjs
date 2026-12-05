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
function validateDeployEvidence(q, policy, observed, now) {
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
        s.validationSha !== q.targetSha || s.requiredCiPassed !== true ||
        s.secretDetectionPassed !== true || s.acceptancePassed !== true ||
        !fresh(s.observedAt)) return deny("release-evidence");
    const p = observed.protection;
    if (p?.verified !== true || p.repositoryId !== q.repositoryId ||
        p.environment !== q.environment || p.requiredReviewers !== true ||
        p.noBypass !== true || p.selfReviewPrevented !== true ||
        !fresh(p.observedAt)) return deny("environment");
    return {admitted:true, actorId:e.actorId, approvalId:a.approvalId, approverId:a.approverId};
  } catch {
    return deny("evidence-or-store-error");
  }
}

export async function admitDeployRequest(q, policy, observed, claim, now) {
  const deny = reason => ({admitted:false, reason});
  try {
    const evidence=validateDeployEvidence(q,policy,observed,now);
    if(!evidence.admitted)return evidence;
    if(typeof claim!=="function")return deny("replay-store");
    const claimed=await claim({repositoryId:q.repositoryId,requestId:q.requestId,approvalId:evidence.approvalId});
    if(claimed!==true)return deny("replay");
    return {admitted:true,reason:"offline-admission-only"};
  }catch{return deny("evidence-or-store-error");}
}

/** Offline sequencing only. Both samples must come from a trusted provider.
 * Consumes the claim once, then re-reads all evidence; never executes anything. */
export async function admitWithOfflineRecheck(q,policy,observe,claim,clock){
  const deny=reason=>({admitted:false,reason});
  try{
    if(!exactRequest(q)||typeof observe!=="function"||typeof claim!=="function"||typeof clock!=="function")
      return deny("malformed");
    const request=Object.freeze({...q});
    const trustedPolicy=Object.freeze({repositoryId:policy?.repositoryId,
      requesterIds:Object.freeze([...(policy?.requesterIds??[])]),
      approverIds:Object.freeze([...(policy?.approverIds??[])])});
    if(!Array.isArray(policy?.requesterIds)||!Array.isArray(policy?.approverIds))return deny("policy");
    const first=await observe(request);
    const before=clock();
    const verified=validateDeployEvidence(request,trustedPolicy,first,before);
    if(!verified.admitted)return verified;
    // Snapshot primitive timestamps before any asynchronous provider/store can reuse the object.
    const sections=["event","approval","release","protection"];
    const firstTimes=sections.map(k=>first[k].observedAt);
    if(await claim({repositoryId:request.repositoryId,requestId:request.requestId,approvalId:verified.approvalId})!==true)return deny("replay");
    // A failure after consumption is deliberately terminal: do not reuse the claim.
    const second=await observe(request);
    const after=clock();
    if(!Number.isSafeInteger(after)||after<before)return deny("clock");
    const rechecked=validateDeployEvidence(request,trustedPolicy,second,after);
    if(!rechecked.admitted)return deny("post-claim-"+rechecked.reason);
    if(rechecked.actorId!==verified.actorId||rechecked.approverId!==verified.approverId||
       rechecked.approvalId!==verified.approvalId)return deny("post-claim-identity");
    if(sections.some((k,i)=>second[k].observedAt<firstTimes[i]))return deny("post-claim-stale");
    return {admitted:true,reason:"offline-rechecked-only"};
  }catch{return deny("evidence-or-store-error");}
}
async function selfTest() {
  const now = 1_000_000;
  const q = {version:1,requestId:"a".repeat(32),repositoryId:11,ref:"refs/heads/main",targetSha:"b".repeat(40),environment:"preview",expiresAt:now+30_000};
  const policy = {repositoryId:11,requesterIds:[22],approverIds:[33]};
  const observed = {event:{authenticated:true,type:"issue_comment.created",actorId:22,repositoryId:11,requestId:q.requestId,observedAt:now},
    approval:{verified:true,revoked:false,intent:"deploy",approvalId:44,approverId:33,repositoryId:11,requestId:q.requestId,ref:q.ref,targetSha:q.targetSha,environment:q.environment,expiresAt:now+30_000,observedAt:now},
    release:{verified:true,repositoryId:11,ref:q.ref,mainSha:q.targetSha,ciSha:q.targetSha,validationSha:q.targetSha,requiredCiPassed:true,secretDetectionPassed:true,acceptancePassed:true,observedAt:now},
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
    ["release",{mainSha:"c".repeat(40)}],["release",{ciSha:"c".repeat(40)}],["release",{validationSha:"c".repeat(40)}],["release",{validationSha:undefined}],["release",{requiredCiPassed:false}],["release",{secretDetectionPassed:false}],["release",{secretDetectionPassed:undefined}],["release",{acceptancePassed:false}],["release",{acceptancePassed:undefined}],["release",{verified:false}],["release",{observedAt:now-60001}],
    ["protection",{verified:false}],["protection",{environment:"production"}],["protection",{requiredReviewers:false}],["protection",{noBypass:false}],["protection",{selfReviewPrevented:false}],["protection",{observedAt:now-60001}]
  ]) check((await verify(q,{...observed,[section]:{...observed[section],...changes}})).admitted,false);
  const legacyRelease = {...observed.release,reviewSha:q.targetSha,independentReviewPassed:true};
  delete legacyRelease.validationSha; delete legacyRelease.secretDetectionPassed; delete legacyRelease.acceptancePassed;
  check((await verify(q,{...observed,release:legacyRelease})).admitted,false);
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

function sha40(v){return typeof v==="string"&&/^[a-f0-9]{40}$/.test(v);}

function canonicalRequest(q){return {version:q.version,requestId:q.requestId,repositoryId:q.repositoryId,ref:q.ref,targetSha:q.targetSha,environment:q.environment,expiresAt:q.expiresAt};}

function requestComment(q,approvalId){return "DEPLOY_REQUEST_V1\n"+JSON.stringify({request:canonicalRequest(q),approvalId});}

function approvalComment(q){return "DEPLOY_APPROVAL_V1\n"+JSON.stringify(canonicalRequest(q));}

function repoName(v){return typeof v==="string"&&/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(v)&&!v.split("/").includes("..")&&!v.split("/").includes(".");}

export function createGitHubRest({repository,readToken,ledgerToken,fetchImpl=globalThis.fetch,timeoutSignal=()=>globalThis.AbortSignal.timeout(10_000)}){
  if(!repoName(repository)||typeof fetchImpl!=="function")throw new Error("invalid GitHub adapter configuration");
  return async (method,path,body,raw=false)=>{
    const read=method==="GET"&&(/^(?:issues\/[1-9]\d*|issues\/comments\/[1-9]\d*|git\/ref\/heads\/(?:main|deploy-request-ledger)|git\/commits\/[a-f0-9]{40}|git\/trees\/[a-f0-9]{40}|git\/blobs\/[a-f0-9]{40})$/.test(path)||/^actions\/workflows\/(?:ci\.yml|secret-detection\.yml)\/runs\?branch=main&head_sha=[a-f0-9]{40}&per_page=100$/.test(path)||/^actions\/runs\/[1-9]\d*\/attempts\/[1-9]\d*\/jobs\?per_page=100$/.test(path));
    const write=(method==="POST"&&["git/trees","git/commits"].includes(path))||(method==="PATCH"&&path==="git/refs/heads/deploy-request-ledger"&&body?.force===false&&sha40(body.sha));
    if(!read&&!write)throw new Error("GitHub adapter operation denied");
    const credential=read?readToken:ledgerToken;
    if(typeof credential!=="string"||!credential||/[\r\n]/.test(credential))throw new Error("GitHub adapter credential missing");
    const response=await fetchImpl("https://api.github.com/repos/"+repository+"/"+path,{method,redirect:"error",signal:timeoutSignal(),headers:{Authorization:"Bearer "+credential,Accept:raw?"application/vnd.github.raw+json":"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28","Content-Type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)})});
    if(!response.ok)throw new Error("GitHub API operation failed");
    return raw?response.text():response.json();
  };
}

export async function readGitHubRequestEvidence({runner,policy,api,now}){
  // Trusted main runner and policy must be established outside this module.
  try{
    if(!Number.isSafeInteger(now)||!repoName(policy?.repository)||!validId(policy.repositoryId)||!validId(policy.issueNumber)||
       policy.credentialSeparationVerified!==true||!Array.isArray(policy.requesterIds)||!Array.isArray(policy.approverIds)||
       !policy.requesterIds.every(validId)||!policy.approverIds.every(validId)||
       policy.requesterIds.some(id=>policy.approverIds.includes(id))||
       runner?.eventName!=="issue_comment"||runner.runAttempt!==1||runner.ref!=="refs/heads/main"||!sha40(runner.sha))return null;
    const e=runner.event,c=e?.comment;
    if(e?.action!=="created"||e.repository?.id!==policy.repositoryId||e.repository?.full_name!==policy.repository||
       e.issue?.number!==policy.issueNumber||e.issue?.pull_request||!validId(c?.id)||!validId(e.sender?.id)||
       e.sender.id!==runner.actorId||runner.actorId!==runner.triggeringActorId||c.user?.id!==e.sender.id||
       !policy.requesterIds.includes(e.sender.id)||typeof c.body!=="string"||c.body.length>2048||!c.body.startsWith("DEPLOY_REQUEST_V1\n"))return null;
    const envelope=JSON.parse(c.body.slice("DEPLOY_REQUEST_V1\n".length)),q=envelope.request,approvalId=envelope.approvalId;
    if(!exactRequest(q)||!validId(approvalId)||approvalId===c.id||q.repositoryId!==policy.repositoryId||q.targetSha!==runner.sha||
       q.expiresAt<=now||q.expiresAt-now>900_000||c.body!==requestComment(q,approvalId))return null;
    const [issue,request,approval,main]=await Promise.all([api("GET","issues/"+policy.issueNumber),api("GET","issues/comments/"+c.id),api("GET","issues/comments/"+approvalId),api("GET","git/ref/heads/main")]);
    const issueUrl="https://api.github.com/repos/"+policy.repository+"/issues/"+policy.issueNumber;
    const unedited=x=>typeof x?.created_at==="string"&&x.created_at===x.updated_at&&Number.isFinite(Date.parse(x.created_at))&&Date.parse(x.created_at)<=now&&now-Date.parse(x.created_at)<=900_000;
    if(issue?.number!==policy.issueNumber||issue.state!=="open"||issue.pull_request||issue.url!==issueUrl||
       main?.ref!=="refs/heads/main"||main.object?.type!=="commit"||main.object.sha!==q.targetSha||
       request?.id!==c.id||request.issue_url!==issueUrl||request.user?.id!==e.sender.id||
       request.body!==c.body||request.created_at!==c.created_at||request.updated_at!==c.updated_at||!unedited(request)||
       q.expiresAt-Date.parse(request.created_at)>900_000||
       approval?.id!==approvalId||approval.issue_url!==issueUrl||approval.user?.type!=="User"||
       !validId(approval.user.id)||!policy.approverIds.includes(approval.user.id)||approval.user.id===e.sender.id||
       approval.performed_via_github_app!==null||approval.body!==approvalComment(q)||!unedited(approval)||
       Date.parse(approval.created_at)>Date.parse(request.created_at)||q.expiresAt-Date.parse(approval.created_at)>900_000)return null;
    return {request:q,event:{authenticated:true,type:"issue_comment.created",actorId:e.sender.id,repositoryId:q.repositoryId,requestId:q.requestId,observedAt:now},
      approval:{verified:true,revoked:false,intent:"deploy",approvalId,approverId:approval.user.id,repositoryId:q.repositoryId,requestId:q.requestId,ref:q.ref,targetSha:q.targetSha,environment:q.environment,expiresAt:q.expiresAt,observedAt:now}};
  }catch{return null;}
}

export function createGitHubReplayClaim({api,repositoryId,ledgerProtectionVerified,attemptNonce=()=>globalThis.crypto.randomUUID()}){
  // Pre-provisioned isolated protected ref only. Never initialize, repair, or retry.
  return async claim=>{
    try{
      if(ledgerProtectionVerified!==true||!validId(repositoryId)||claim?.repositoryId!==repositoryId||
        typeof claim.requestId!=="string"||!/^[a-f0-9]{32}$/.test(claim.requestId)||!validId(claim.approvalId))return false;
      const ref=await api("GET","git/ref/heads/deploy-request-ledger");
      if(ref?.ref!=="refs/heads/deploy-request-ledger"||ref.object?.type!=="commit"||!sha40(ref.object.sha))return false;
      const parent=ref.object.sha,commit=await api("GET","git/commits/"+parent);
      if(commit?.sha!==parent||!sha40(commit.tree?.sha))return false;
      const tree=await api("GET","git/trees/"+commit.tree.sha);
      if(tree?.sha!==commit.tree.sha||tree.truncated!==false||!Array.isArray(tree.tree)||tree.tree.length!==1)return false;
      const file=tree.tree[0];
      if(file.path!=="deploy-request-ledger.json"||file.mode!=="100644"||file.type!=="blob"||!sha40(file.sha))return false;
      const raw=await api("GET","git/blobs/"+file.sha,undefined,true);
      if(typeof raw!=="string"||raw.length>500_000)return false;
      const ledger=JSON.parse(raw);
      if(ledger?.version!==1||ledger.repositoryId!==repositoryId||Object.keys(ledger).length!==3||!Array.isArray(ledger.claims)||ledger.claims.length>=4096)return false;
      const requests=new Set(),approvals=new Set();
      for(const item of ledger.claims){
        if(!item||Object.keys(item).length!==2||typeof item.requestId!=="string"||!/^[a-f0-9]{32}$/.test(item.requestId)||!validId(item.approvalId)||requests.has(item.requestId)||approvals.has(item.approvalId))return false;
        requests.add(item.requestId);approvals.add(item.approvalId);
      }
      if(requests.has(claim.requestId)||approvals.has(claim.approvalId))return false;
      const nonce=attemptNonce();
      if(typeof nonce!=="string"||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(nonce))return false;
      ledger.claims.push({requestId:claim.requestId,approvalId:claim.approvalId});
      const nextTree=await api("POST","git/trees",{tree:[{path:"deploy-request-ledger.json",mode:"100644",type:"blob",content:JSON.stringify(ledger)+"\n"}]});
      if(!sha40(nextTree?.sha))return false;
      // Distinct attempt nonce prevents identical sibling commit SHAs.
      const nextCommit=await api("POST","git/commits",{message:"Consume deploy request and approval "+nonce,tree:nextTree.sha,parents:[parent]});
      if(!sha40(nextCommit?.sha)||nextCommit.sha===parent)return false;
      const result=await api("PATCH","git/refs/heads/deploy-request-ledger",{sha:nextCommit.sha,force:false});
      return result?.ref==="refs/heads/deploy-request-ledger"&&result.object?.type==="commit"&&result.object.sha===nextCommit.sha;
    }catch{return false;}
  };
}

async function adapterSelfTest(){
  let count=0;const check=(actual,expected)=>{if(actual!==expected)throw new Error("gateway adapter assertion "+(count+1)+" failed");count++;};
  const now=Date.parse("2026-01-01T00:00:30Z"),created="2026-01-01T00:00:00Z",repo="example/project",url="https://api.github.com/repos/"+repo+"/issues/9",q={version:1,requestId:"a".repeat(32),repositoryId:11,ref:"refs/heads/main",targetSha:"b".repeat(40),environment:"preview",expiresAt:now+30000};
  const policy={repository:repo,repositoryId:11,issueNumber:9,requesterIds:[22],approverIds:[33],credentialSeparationVerified:true};
  const comment={id:55,body:requestComment(q,44),user:{id:22},created_at:created,updated_at:created,issue_url:url};
  const runner={eventName:"issue_comment",runAttempt:1,ref:q.ref,sha:q.targetSha,actorId:22,triggeringActorId:22,event:{action:"created",repository:{id:11,full_name:repo},issue:{number:9},sender:{id:22},comment}};
  const replies={"issues/9":{number:9,state:"open",url},"issues/comments/55":comment,"issues/comments/44":{id:44,body:approvalComment(q),user:{id:33,type:"User"},performed_via_github_app:null,created_at:created,updated_at:created,issue_url:url},"git/ref/heads/main":{ref:q.ref,object:{sha:q.targetSha,type:"commit"}}};
  const read=(patch={},context=runner,p=policy)=>readGitHubRequestEvidence({runner:context,policy:p,now,api:async(method,path)=>{if(method!=="GET")throw Error("unexpected write");return {...replies[path],...patch[path]};}});
  check((await read())?.approval.approverId,33);
  for(const [path,patch] of [["issues/9",{state:"closed"}],["issues/9",{pull_request:{}}],["issues/comments/55",{body:"changed"}],["issues/comments/55",{updated_at:"2026-01-01T00:00:01Z"}],["issues/comments/44",{body:"approved"}],["issues/comments/44",{user:{id:22,type:"User"}}],["issues/comments/44",{user:{id:33,type:"Bot"}}],["issues/comments/44",{performed_via_github_app:{id:1}}],["issues/comments/44",{performed_via_github_app:undefined}],["issues/comments/44",{updated_at:"2026-01-01T00:00:01Z"}],["issues/comments/44",{issue_url:"wrong"}],["issues/comments/44",{created_at:"2025-12-31T23:00:00Z",updated_at:"2025-12-31T23:00:00Z"}],["git/ref/heads/main",{object:{sha:"c".repeat(40),type:"commit"}}]])check(await read({[path]:patch}),null);
  for(const changed of [{runAttempt:2},{triggeringActorId:33},{eventName:"pull_request"},{ref:"refs/heads/other"},{event:{...runner.event,action:"edited"}},{event:{...runner.event,repository:{id:99,full_name:repo}}},{event:{...runner.event,comment:{...comment,body:comment.body+" "}}}])check(await read({}, {...runner,...changed}),null);
  check(await read({}, {...runner,event:{...runner.event,comment:{...comment,updated_at:"2026-01-01T00:00:01Z"}}}),null);
  check(await read({},runner,{...policy,credentialSeparationVerified:false}),null);
  check(await readGitHubRequestEvidence({runner,policy,now,api:async()=>{throw Error("API unavailable");}}),null);
  const ledgerRef="refs/heads/deploy-request-ledger",hash=n=>n.toString(16).padStart(40,"0");
  let current=hash(1),seq=5,patches=0,nonceSeq=0;
  const commits=new Map([[current,{sha:current,tree:{sha:hash(2)}}]]),trees=new Map([[hash(2),{sha:hash(2),truncated:false,tree:[{path:"deploy-request-ledger.json",mode:"100644",type:"blob",sha:hash(3)}]}]]),blobs=new Map([[hash(3),JSON.stringify({version:1,repositoryId:11,claims:[]})]]),treeByContent=new Map(),commitByContent=new Map();
  const api=async(method,path,body)=>{
    if(method==="GET"&&path==="git/ref/heads/deploy-request-ledger")return {ref:ledgerRef,object:{type:"commit",sha:current}};
    if(method==="GET"){const key=path.split("/").at(-1);return path.startsWith("git/commits/")?commits.get(key):path.startsWith("git/trees/")?trees.get(key):blobs.get(key);}
    if(method==="POST"&&path==="git/trees"){const content=body.tree[0].content;if(treeByContent.has(content))return {sha:treeByContent.get(content)};const sha=hash(seq++),blob=hash(seq++);treeByContent.set(content,sha);blobs.set(blob,content);trees.set(sha,{sha,truncated:false,tree:[{...body.tree[0],sha:blob}]});return {sha};}
    if(method==="POST"&&path==="git/commits"){const key=JSON.stringify(body);if(commitByContent.has(key))return {sha:commitByContent.get(key)};const sha=hash(seq++);commitByContent.set(key,sha);commits.set(sha,{sha,tree:{sha:body.tree},parent:body.parents[0]});return {sha};}
    if(method==="PATCH"&&path==="git/refs/heads/deploy-request-ledger"){if(body.force!==false)throw Error("force");if(body.sha===current)return {ref:ledgerRef,object:{type:"commit",sha:current}};if(commits.get(body.sha).parent!==current)throw Error("non-fast-forward");current=body.sha;patches++;return {ref:ledgerRef,object:{type:"commit",sha:current}};}
    throw Error("unexpected API route");
  };
  const make=(a=api,verified=true)=>createGitHubReplayClaim({api:a,repositoryId:11,ledgerProtectionVerified:verified,attemptNonce:()=>"00000000-0000-4000-8000-"+(++nonceSeq).toString(16).padStart(12,"0")}),claim={repositoryId:11,requestId:q.requestId,approvalId:44};
  const same=await Promise.all([make()(claim),make()(claim)]);check(same.filter(Boolean).length,1);check(patches,1);
  check(await make()(claim),false);check(await make()({...claim,requestId:"c".repeat(32)}),false);check(await make()({...claim,approvalId:45}),false);
  const pair=await Promise.all([make()({...claim,requestId:"d".repeat(32),approvalId:45}),make()({...claim,requestId:"e".repeat(32),approvalId:46})]);check(pair.filter(Boolean).length,1);check(patches,2);
  check(await make(api,false)({...claim,requestId:"f".repeat(32),approvalId:47}),false);
  check(await make(async()=>{throw Error("missing ref");})(claim),false);
  const corrupt=async(method,path,body,raw)=>path.startsWith("git/blobs/")?"invalid JSON":api(method,path,body,raw);
  check(await make(corrupt)(claim),false);
  const ambiguous=async(method,path,body,raw)=>{const result=await api(method,path,body,raw);if(method==="PATCH")throw Error("lost response");return result;};
  const third={...claim,requestId:"f".repeat(32),approvalId:47};check(await make(ambiguous)(third),false);check(await make()(third),false);check(patches,3);
  let calls=0;const fake=async(url,options)=>{calls++;check(url,"https://api.github.com/repos/example/project/git/ref/heads/main");check(options.redirect,"error");return {ok:true,json:async()=>({ok:true})};};
  const rest=createGitHubRest({repository:repo,readToken:"fixture",fetchImpl:fake,timeoutSignal:()=>undefined});
  check((await rest("GET","git/ref/heads/main")).ok,true);
  for(const [method,path,body] of [["GET","../other"],["PATCH","git/refs/heads/main",{sha:q.targetSha,force:false}],["PATCH","git/refs/heads/deploy-request-ledger",{sha:q.targetSha,force:true}],["POST","actions/workflows/deploy/dispatches",{}]]){let rejected=false;try{await rest(method,path,body);}catch{rejected=true;}check(rejected,true);}
  check(calls,1);
  return count;
}


/** Dormant, GET-only release evidence adapter. Never dispatches workflows.
 * Acceptance must be independently established by the trusted caller; no
 * comment, PR success or mere workflow name proves acceptance of main. */
const releaseRequiredSteps = Object.freeze([
  "Verify work selection against main Roadmap focus",
  "Select required validation tier (fail-closed)",
  "Verify read-only resume and local checkpoint safety",
  "Verify read-only Preview change planner",
  "Install dependencies",
  "Verify portable Workflow/AuthZ reuse (impact selected)",
  "Validate public repository entrypoints",
  "Migrate local D1",
  "Verify local D1 schema",
  "Full local validation core",
  "D1 local performance regression (impact selected)",
  "Operation mode local D1 regression (impact selected)",
  "Master Local D1 atomicity (impact selected)",
  "Lint",
  "Build",
  "Seed protected boundary fixture",
  "Runtime and protected boundary test"
]);
export async function readGitHubReleaseEvidence({request:q,policy,api,acceptance,now}){
  try{
    if(!exactRequest(q)||!Number.isSafeInteger(now)||q.expiresAt<=now||
       policy?.repositoryId!==q.repositoryId||!validId(policy.ciWorkflowId)||
       !validId(policy.secretWorkflowId)||policy.ciWorkflowId===policy.secretWorkflowId||
       acceptance?.verified!==true||acceptance.repositoryId!==q.repositoryId||
       acceptance.targetSha!==q.targetSha||acceptance.passed!==true||
       !Number.isSafeInteger(acceptance.observedAt)||acceptance.observedAt>now||
       now-acceptance.observedAt>60_000||typeof api!=="function")return null;
    const current=async()=>{
      const ref=await api("GET","git/ref/heads/main");
      return ref?.ref===q.ref&&ref.object?.type==="commit"&&ref.object.sha===q.targetSha;
    };
    if(!await current())return null;
    const inspect=async(file,id,jobName)=>{
      const path="actions/workflows/"+file+"/runs?branch=main&head_sha="+q.targetSha+"&per_page=100";
      const response=await api("GET",path);
      if(!Number.isSafeInteger(response?.total_count)||response.total_count<1||response.total_count>100||
         !Array.isArray(response.workflow_runs)||response.workflow_runs.length!==response.total_count)return false;
      const validRun=r=>validId(r?.id)&&validId(r.run_attempt)&&r.workflow_id===id&&
        r.path===".github/workflows/"+file&&r.head_sha===q.targetSha&&r.head_branch==="main"&&
        r.repository?.id===q.repositoryId&&r.head_repository?.id===q.repositoryId&&
        ["workflow_dispatch","schedule"].includes(r.event)&&Number.isFinite(Date.parse(r.created_at))&&
        Date.parse(r.created_at)<=now;
      if(!response.workflow_runs.every(validRun))return false;
      const ordered=[...response.workflow_runs].sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at)||b.id-a.id);
      if(new Set(ordered.map(r=>r.id)).size!==ordered.length)return false;
      const run=ordered[0];
      if(run.status!=="completed"||run.conclusion!=="success"||
         !Number.isFinite(Date.parse(run.updated_at))||Date.parse(run.updated_at)>now||
         Date.parse(run.updated_at)<Date.parse(run.created_at))return false;
      const jobs=await api("GET","actions/runs/"+run.id+"/attempts/"+run.run_attempt+"/jobs?per_page=100");
      if(jobs?.total_count!==1||!Array.isArray(jobs.jobs)||jobs.jobs.length!==1)return false;
      const job=jobs.jobs[0];
      return job.name===jobName&&job.run_id===run.id&&job.run_attempt===run.run_attempt&&
        job.head_sha===q.targetSha&&job.status==="completed"&&job.conclusion==="success"&&
        Array.isArray(job.steps)&&job.steps.length>0&&
        job.steps.every(s=>s.status==="completed"&&["success","skipped"].includes(s.conclusion))&&
        (file==="ci.yml"?releaseRequiredSteps:["Scan tracked files for secret candidates"]).every(name=>
          job.steps.filter(s=>s.name===name).length===1&&job.steps.some(s=>s.name===name&&s.conclusion==="success"));
    };
    const [ci,secret]=await Promise.all([inspect("ci.yml",policy.ciWorkflowId,"validate"),inspect("secret-detection.yml",policy.secretWorkflowId,"scan-secrets")]);
    if(!ci||!secret||!await current())return null;
    return {verified:true,repositoryId:q.repositoryId,ref:q.ref,mainSha:q.targetSha,
      ciSha:q.targetSha,validationSha:q.targetSha,requiredCiPassed:true,secretDetectionPassed:true,
      acceptancePassed:true,observedAt:now};
  }catch{return null;}
}
async function releaseSelfTest(){
  const now=Date.parse("2026-01-01T00:00:30Z"),t="2026-01-01T00:00:00Z",sha="a".repeat(40);
  const q={version:1,requestId:"b".repeat(32),repositoryId:11,ref:"refs/heads/main",targetSha:sha,environment:"preview",expiresAt:now+10000};
  const policy={repositoryId:11,ciWorkflowId:31,secretWorkflowId:32},acceptance={verified:true,repositoryId:11,targetSha:sha,passed:true,observedAt:now};
  const run=(file,id,w)=>({id,run_attempt:1,workflow_id:w,path:".github/workflows/"+file,head_sha:sha,head_branch:"main",repository:{id:11},head_repository:{id:11},event:"workflow_dispatch",created_at:t,updated_at:t,status:"completed",conclusion:"success"});
  const jobs=(id,name,step)=>({total_count:1,jobs:[{name,run_id:id,run_attempt:1,head_sha:sha,status:"completed",conclusion:"success",steps:(name==="validate"?releaseRequiredSteps:[step]).map(name=>({name,status:"completed",conclusion:"success"}))}]});
  const ci="actions/workflows/ci.yml/runs?branch=main&head_sha="+sha+"&per_page=100",scanRoute="actions/workflows/secret-detection.yml/runs?branch=main&head_sha="+sha+"&per_page=100";
  const cj="actions/runs/41/attempts/1/jobs?per_page=100",sj="actions/runs/42/attempts/1/jobs?per_page=100",ref="git/ref/heads/main";
  const baseline={[ref]:{ref:q.ref,object:{type:"commit",sha}},[ci]:{total_count:1,workflow_runs:[run("ci.yml",41,31)]},[scanRoute]:{total_count:1,workflow_runs:[run("secret-detection.yml",42,32)]},[cj]:jobs(41,"validate","Verify work selection against main Roadmap focus"),[sj]:jobs(42,"scan-secrets","Scan tracked files for secret candidates")};
  let count=0;
  const check=(a,b)=>{if(a!==b)throw Error("release evidence fixture "+(count+1));count++;};
  const read=(patch={},extra={})=>readGitHubReleaseEvidence({request:q,policy,acceptance,now,api:async(method,path)=>{if(method!=="GET")throw Error("write");return {...baseline[path],...patch[path]};},...extra});
  check((await read())?.verified,true);
  for(const change of [{head_sha:"c".repeat(40)},{head_branch:"feature"},{event:"pull_request"},{workflow_id:32},{path:".github/workflows/other.yml"},{status:"in_progress"},{conclusion:"failure"},{repository:{id:99}},{head_repository:{id:99}}])check(await read({[ci]:{workflow_runs:[{...baseline[ci].workflow_runs[0],...change}]}}),null);
  for(const change of [{head_sha:"c".repeat(40)},{run_attempt:2},{conclusion:"failure"},{steps:[]}])check(await read({[sj]:{jobs:[{...baseline[sj].jobs[0],...change}]}}),null);
  for(const name of ["Full local validation core","D1 local performance regression (impact selected)","Runtime and protected boundary test"]){
    const original=baseline[cj].jobs[0];
    check(await read({[cj]:{jobs:[{...original,steps:original.steps.filter(s=>s.name!==name)}]}}),null);
    check(await read({[cj]:{jobs:[{...original,steps:original.steps.map(s=>s.name===name?{...s,conclusion:"skipped"}:s)}]}}),null);
  }
  check(await read({[ci]:{total_count:101}}),null);
  check(await read({[ci]:{total_count:0,workflow_runs:[]}}),null);
  check(await read({[ci]:{total_count:2,workflow_runs:[baseline[ci].workflow_runs[0],{...baseline[ci].workflow_runs[0],id:43,conclusion:"failure"}]}}),null);
  check(await read({}, {acceptance:{...acceptance,passed:false}}),null);
  check(await read({}, {acceptance:{...acceptance,observedAt:now-60001}}),null);
  check(await read({}, {api:async()=>{throw Error("unavailable");}}),null);
  let refs=0;check(await read({}, {api:async(_,path)=>path===ref&&++refs===2?{ref:q.ref,object:{type:"commit",sha:"c".repeat(40)}}:baseline[path]}),null);
  return count;
}


async function recheckSelfTest(){
  const now=1000000,q={version:1,requestId:"a".repeat(32),repositoryId:11,ref:"refs/heads/main",targetSha:"b".repeat(40),environment:"preview",expiresAt:now+30000};
  const policy={repositoryId:11,requesterIds:[22,23],approverIds:[33,34]};
  const base={event:{authenticated:true,type:"issue_comment.created",actorId:22,repositoryId:11,requestId:q.requestId,observedAt:now},
    approval:{verified:true,revoked:false,intent:"deploy",approvalId:44,approverId:33,repositoryId:11,requestId:q.requestId,ref:q.ref,targetSha:q.targetSha,environment:q.environment,expiresAt:q.expiresAt,observedAt:now},
    release:{verified:true,repositoryId:11,ref:q.ref,mainSha:q.targetSha,ciSha:q.targetSha,validationSha:q.targetSha,requiredCiPassed:true,secretDetectionPassed:true,acceptancePassed:true,observedAt:now},
    protection:{verified:true,repositoryId:11,environment:q.environment,requiredReviewers:true,noBypass:true,selfReviewPrevented:true,observedAt:now}};
  let count=0;
  const check=(a,b)=>{if(a!==b)throw Error("post-claim fixture "+(count+1));count++;};
  const run=async({patch={},firstPatch={},claimResult=true,after=now+1,throwSecond=false}={})=>{
    let reads=0,claims=0,ticks=0;const order=[];
    const out=await admitWithOfflineRecheck(q,policy,async(request)=>{
      if(request.targetSha!==q.targetSha)throw Error("target");
      order.push("read");reads++;
      if(reads===2&&throwSecond)throw Error("read unavailable");
      return Object.fromEntries(Object.entries(base).map(([k,v])=>[k,{...v,...(reads===1?firstPatch[k]:patch[k])}]));
    },async(keys)=>{order.push("claim");claims++;if(keys.approvalId!==44)throw Error("claim identity");return claimResult;},()=>++ticks===1?now:after);
    return {out,reads,claims,order:order.join(",")};
  };
  const good=await run();check(good.out.admitted,true);check(good.order,"read,claim,read");check(good.claims,1);
  for(const [section,changes] of [["approval",{revoked:true}],["approval",{approvalId:45}],["approval",{approverId:34}],["event",{actorId:23}],["release",{mainSha:"c".repeat(40)}],["release",{requiredCiPassed:false}],["protection",{noBypass:false}],["protection",{observedAt:now-1}]]){
    const result=await run({patch:{[section]:changes}});check(result.out.admitted,false);check(result.claims,1);
  }
  const expired=await run({after:q.expiresAt});check(expired.out.admitted,false);check(expired.claims,1);
  check((await run({after:now-1})).out.admitted,false);
  const denied=await run({firstPatch:{approval:{revoked:true}}});check(denied.out.admitted,false);check(denied.claims,0);
  const duplicate=await run({claimResult:false});check(duplicate.out.admitted,false);check(duplicate.reads,1);
  const lost=await run({throwSecond:true});check(lost.out.admitted,false);check(lost.claims,1);
  // Provider may return one shared mutable record; the first sample is still immutable evidence.
  for(const section of ["event","approval","release","protection"]){
    const shared=Object.fromEntries(Object.entries(base).map(([k,v])=>[k,{...v}]));
    let reads=0,claims=0;
    const outcome=await admitWithOfflineRecheck(q,policy,async()=>{
      if(++reads===2)shared[section].observedAt=now-1;
      return shared;
    },async()=>{claims++;return true;},()=>now);
    check(outcome.admitted,false);check(outcome.reason,"post-claim-stale");check(claims,1);
  }
  // The same strict comparison is applied even if a provider has a prototype-backed record.
  const inherited=Object.create(base);
  const next={...base,protection:{...base.protection,observedAt:now-1}};
  let n=0;
  const outcome=await admitWithOfflineRecheck(q,policy,async()=>++n===1?inherited:next,async()=>true,()=>now);
  check(outcome.admitted,false);check(outcome.reason,"post-claim-stale");
  return count;
}

if (process.argv.includes("--self-test")) {
  const count = await selfTest();
  const adapterCount = await adapterSelfTest();
  const releaseCount = await releaseSelfTest();
  const recheckCount = await recheckSelfTest();
  console.log(`[deploy-request-gateway] ${count + adapterCount + releaseCount + recheckCount} assertions PASS (offline fixtures only)`);
}
