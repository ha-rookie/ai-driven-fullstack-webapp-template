#!/usr/bin/env node
/** #547 A1: bounded GET and local snapshots only; no execution authority. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { fetchLiveResume } from "./dev-loop-resume.mjs";
import { evaluate, decisionSelfTest } from "./dev-loop-decision.mjs";
const SHA=/^[a-f0-9]{40}$/u;
const REPO=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const LIMIT=2*1024*1024;
const positive=x=>Number.isSafeInteger(x)&&x>0;
const canonical=x=>Array.isArray(x)?x.map(canonical):x&&typeof x==="object"?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
const same=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
function args(argv) {
  if(argv.length===1&&argv[0]==="--self-test")return {selfTest:true};
  const flags=["--repo","--issue","--pr","--policy-snapshot","--contract-snapshot","--budget-snapshot","--action"],a={};
  for(let i=0;i<argv.length;i++){const k=argv[i];if(!flags.includes(k)||Object.hasOwn(a,k)||!argv[i+1]||argv[i+1].startsWith("--"))throw Error("invalid_arguments");a[k]=argv[++i];}
  const repository=a["--repo"],issueNumber=Number(a["--issue"]),prNumber=a["--pr"]?Number(a["--pr"]):null;
  if(!REPO.test(repository||"")||repository.split("/").some(x=>x==="."||x==="..")||!positive(issueNumber)||(prNumber!==null&&!positive(prNumber)))throw Error("invalid_scope");
  return {repository,issueNumber,prNumber,policyPath:a["--policy-snapshot"],contractPath:a["--contract-snapshot"],budgetPath:a["--budget-snapshot"],requestedAction:a["--action"]||"plan"};
}
async function readSnapshot(path){if(!path)return null;const data=await readFile(path);if(data.length>LIMIT)throw Error("snapshot_too_large");return JSON.parse(data.toString("utf8"));}
async function get(repository,suffix){
  const token=process.env.GITHUB_TOKEN||process.env.GH_TOKEN;
  const response=await fetch("https://api.github.com/repos/"+repository+"/"+suffix,{method:"GET",redirect:"error",signal:AbortSignal.timeout(12000),headers:{Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28",...(token?{Authorization:"Bearer "+token}:{})}});
  if(!response.ok)throw Error("github_get_failed");
  if(Number(response.headers.get("content-length")||0)>LIMIT)throw Error("response_too_large");
  const body=await response.text();if(Buffer.byteLength(body)>LIMIT)throw Error("response_too_large");return JSON.parse(body);
}
async function pages(read,route){
  const all=[];
  for(let p=1;p<=10;p++){const a=await read(route+(route.includes("?")?"&":"?")+"per_page=100&page="+p);if(!Array.isArray(a)||a.length>100)throw Error("invalid_page");all.push(...a);if(a.length<100)return all;}
  throw Error("pagination_limit_unverified");
}
const linked=(p,n)=>new RegExp("(?:^|[^0-9])#"+n+"(?![0-9])","u").test(String(p.title||"")+"\n"+String(p.body||""));
export async function buildPlan({repository,issueNumber,prNumber=null,policySnapshot,contract,budget,requestedAction="plan",read=get,resume=fetchLiveResume}){
  const live={repository,issueNumber,prNumber,complete:false,stable:false};
  if(!REPO.test(repository||"")||repository.split("/").some(x=>x==="."||x==="..")||!positive(issueNumber)||(prNumber!==null&&!positive(prNumber)))return evaluate({live,requestedAction});
  try {
    const api=s=>read(repository,s),ref=()=>api("git/ref/heads/main");
    const first=await ref();if(first.ref!=="refs/heads/main"||first.object?.type!=="commit"||!SHA.test(first.object.sha))throw Error("invalid_main");
    live.mainSha=first.object.sha;
    const issue=await api("issues/"+issueNumber);
    if(issue.number!==issueNumber||issue.pull_request||!["open","closed"].includes(issue.state))throw Error("issue_identity");
    live.issueState=issue.state;
    const raw=await api("contents/config/work-selection-policy.json?ref="+live.mainSha);
    if(raw.type!=="file"||raw.encoding!=="base64"||typeof raw.content!=="string")throw Error("policy_unverified");
    const actual=JSON.parse(Buffer.from(raw.content,"base64").toString("utf8"));
    const policy=policySnapshot&&policySnapshot.policyRef===live.mainSha&&same(policySnapshot.value,actual)?{policyRef:live.mainSha,value:actual}:null;
    const candidates=(await pages(api,"pulls?state=open")).filter(p=>linked(p,issueNumber));
    if(candidates.some(p=>!positive(p.number)))throw Error("pr_candidates_invalid");
    live.candidatePrs=candidates.map(p=>p.number);live.candidatesComplete=true;
    if(prNumber===null&&candidates.length===1)prNumber=candidates[0].number;
    live.prNumber=prNumber;
    if(prNumber!==null){
      const p=await api("pulls/"+prNumber);
      live.baseSha=p.base?.sha;live.headSha=p.head?.sha;live.branch=p.head?.ref;
      live.prIdentityVerified=p.number===prNumber&&p.state==="open"&&p.base?.ref==="main"&&p.base?.repo?.full_name===repository&&p.head?.repo?.full_name===repository&&linked(p,issueNumber)&&SHA.test(live.headSha||"");
      const changed=await pages(api,"pulls/"+prNumber+"/files");
      if(changed.length!==p.changed_files||changed.some(x=>typeof x.filename!=="string"||x.previous_filename))throw Error("diff_unverified");
      live.changedPaths=changed.map(x=>x.filename);
      const state=await resume({repository,issueNumber,prNumber});
      if(state.repository!==repository||state.issueNumber!==issueNumber||state.prNumber!==prNumber||state.headSha!==live.headSha||state.baseSha!==live.baseSha||state.sourceOfTruth!=="fresh_github_issue_pr_actions_get")throw Error("resume_mismatch");
      live.ciHeadSha=state.headSha;live.checks=state.checks;
      // REST comments/reviews do not prove thread resolution. Never infer clear.
      live.reviewThreads="unverified";
      const again=await api("pulls/"+prNumber);
      if(again.head?.sha!==live.headSha||again.base?.sha!==live.baseSha||again.state!==p.state||again.changed_files!==p.changed_files)throw Error("pr_changed");
    }
    const last=await ref();
    if(last.ref!==first.ref||last.object?.type!=="commit"||last.object?.sha!==live.mainSha)throw Error("main_changed");
    live.complete=true;live.stable=true;
    return evaluate({live,policy,contract,budget,requestedAction});
  }catch{return evaluate({live,policy:null,contract,budget,requestedAction});}
}
export async function planSelfTest(){
  const repository="example/repo",issueNumber=547;
  for(const error of [Error("403"),Error("timeout")]){
    const x=await buildPlan({repository,issueNumber,read:async()=>{throw error;}});
    assert.equal(x.decision,"BLOCKED");assert.equal(x.reasonCodes[0],"github_api_unavailable");assert.equal(x.permittedToExecute,false);
  }
  // Adapter success path and main race; all read calls mocked.
  const sha="a".repeat(40),value={schemaVersion:1,roadmapIssue:132,enforceFromPrNumber:598,focusIssues:[291],approvedExceptions:[{issue:547,reason:"User-authorized bounded Phase A read-only exception"}],governanceChangeIssues:[597]};
  const contract={repository,issueNumber,goal:"plan",inScope:["read"],outOfScope:["write"],riskLevel:"MEDIUM",validation:["test"],stopConditions:["unknown"],plannedFiles:["scripts/a.mjs"],exceptionVerified:true};
  const mock=async(_,route)=>{
    if(route==="git/ref/heads/main")return {ref:"refs/heads/main",object:{type:"commit",sha}};
    if(route==="issues/547")return {number:547,state:"open",body:"untrusted"};
    if(route.startsWith("contents/"))return {type:"file",encoding:"base64",content:Buffer.from(JSON.stringify(value)).toString("base64")};
    if(route.startsWith("pulls?"))return [];
    throw Error("unexpected_route");
  };
  const input={repository,issueNumber,contract,policySnapshot:{policyRef:sha,value},read:mock};
  assert.equal((await buildPlan(input)).decision,"READ_ONLY_NEXT_STEP");
  let refs=0;assert.equal((await buildPlan({...input,read:async(repo,route)=>route==="git/ref/heads/main"&&++refs===2?{ref:"refs/heads/main",object:{type:"commit",sha:"b".repeat(40)}}:mock(repo,route)})).decision,"BLOCKED");
  return 1; // A18; A20 is the existing checkpoint suite.
}
async function main(){
  const a=args(process.argv.slice(2));
  if(a.selfTest){console.log("Dev-loop decision/plan self-test: "+(decisionSelfTest()+await planSelfTest())+" cases passed (A20 in checkpoint suite)");return;}
  const [policySnapshot,contract,budget]=await Promise.all([readSnapshot(a.policyPath),readSnapshot(a.contractPath),readSnapshot(a.budgetPath)]);
  const result=await buildPlan({...a,policySnapshot,contract,budget});process.stdout.write(JSON.stringify(result,null,2)+"\n");
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(()=>{console.error("dev_loop_plan_error: input_or_snapshot_unavailable");process.exitCode=1;});
