import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { handleJobOperationsApi, handleDataCorrectionApi, JobRecoveryRegistry,
  DataCorrectionRegistry } from "../src/worker/administration";
import { deriveCsrfToken } from "../src/worker/http";
import { OPERATIONS_POLICY_VERSION } from "../src/worker/operations";

const scope="workhub-company", time="2026-12-10T00:00:00.000Z";
const auditAction="operation.RESTORE_SOFT_DELETED_RESOURCE";
const fixture=(fault:"none"|"admission"|"outcome")=>{
  const sqlite=new DatabaseSync(":memory:");
  for(const name of ["0012_idempotency_store.sql","0013_idempotency_response_replay.sql","0016_durable_audit_storage.sql"])
    sqlite.exec(readFileSync("migrations/"+name,"utf8"));
  let effects=0,attempt=1,updatedAt=time;
  const auditRows=()=>sqlite.prepare("SELECT action,record_json FROM durable_audit_events ORDER BY rowid").all();
  const db={prepare(sql:string){return {bind(...args:SQLInputValue[]){return {
    async first(){
      if(sql.includes("FROM application_sessions"))return {id:"operator",displayName:null,expiresAt:"2099-01-01T00:00:00.000Z",lastSeenAt:new Date().toISOString()};
      if(sql.includes("FROM scope_memberships"))return {scopeId:scope,userId:"operator",role:"system_admin"};
      if(sql.includes("FROM example_resource_scope_bindings"))return {scopeId:scope};
      if(sql.includes("FROM async_job_runs"))return {job_id:"job-1",job_type:"test.recovery",state:"failed",attempt,
        updated_at:updatedAt,idempotency_key:"job-key",payload_fingerprint:"fingerprint",failure_code:"failed"};
      return sqlite.prepare(sql).get(...args)??null;
    },
    async run(){
      if(sql.includes("INSERT INTO durable_audit_events")){
        const action=String(args[5]);
        if(fault==="admission"&&action.endsWith(".admitted")||fault==="outcome"&&!action.endsWith(".admitted"))
          throw Error("injected durable storage failure");
      }
      return {meta:{changes:Number(sqlite.prepare(sql).run(...args).changes)}};
    },
  };}};}} as unknown as D1Database;
  const env={DB:db,RUNTIME_ENVIRONMENT:"test"};
  const request=async(path:string,body:Record<string,unknown>)=>new Request("https://example.test"+path,{
    method:"POST",headers:{cookie:"app_session=test-fixture-token","x-csrf-token":await deriveCsrfToken("test-fixture-token"),
      "content-type":"application/json","idempotency-key":"correction-key"},body:JSON.stringify(body)});
  const confirmation={reason:"private correction reason",confirmed:true,previewPolicyVersion:OPERATIONS_POLICY_VERSION};
  const auditLogger={write(){}};
  const correction=async()=>handleDataCorrectionApi(await request(
    "/api/admin/data-corrections/RESTORE_SOFT_DELETED_RESOURCE/execute?scopeId="+scope+"&resourceId=resource-1",
    {...confirmation,expectedVersion:2}),env,"req-correction",{auditLogger,registry:new DataCorrectionRegistry([{
      definition:{key:"RESTORE_SOFT_DELETED_RESOURCE",version:1,capability:"data_correction:restore",risk:"CONTROLLED_CHANGE",
        reversible:true,idempotent:false,requiresReason:true,supportsPreview:true,requiresVerification:true},
      async execute(){assert.equal(auditRows()[0]?.action,auditAction+".admitted");effects++;return {result:"SUCCESS"};},
      async verify(){return {passed:true};},
    }])});
  const job=async()=>handleJobOperationsApi(await request("/api/admin/jobs/job-1/retry?scopeId="+scope,
    {...confirmation,expectedAttempt:1,expectedUpdatedAt:time}),env,"req-job",{auditLogger,singleScopeSummaryId:scope,
    recoveryRegistry:new JobRecoveryRegistry([{jobType:"test.recovery",async recover(){
      assert.equal(auditRows()[0]?.action,"operation.JOB_RETRY.admitted");effects++;
      attempt++;updatedAt="2026-12-10T00:01:00.000Z";return {result:"SUCCESS"};
    }}])});
  return {sqlite,auditRows,correction,job,effects:()=>effects};
};
test("#430 actual Data Correction route awaits durable admission and consumes uncertain idempotency key",async()=>{
  for(const fault of ["none","admission","outcome"] as const){
    const f=fixture(fault);try{
      const response=await f.correction();assert.ok(response);
      const result=await response.json() as {execution:{result:string};correction:unknown};
      assert.equal(result.execution.result,fault==="none"?"SUCCESS":fault==="admission"?"REJECTED":"UNKNOWN");
      assert.equal(f.effects(),fault==="admission"?0:1);
      if(fault==="outcome")assert.equal(result.correction,null);
      const repeated=await f.correction();assert.ok(repeated);
      assert.equal(repeated.status,fault==="none"?200:409);
      assert.equal(f.effects(),fault==="admission"?0:1);
      assert.equal(f.auditRows().length,fault==="none"?2:fault==="admission"?0:1);
      assert.doesNotMatch(JSON.stringify(f.auditRows()),/private correction reason|correction-key/);
    }finally{f.sqlite.close();}
  }
});
test("#430 actual Job Retry route awaits durable admission and rejects a stale reviewed generation",async()=>{
  for(const fault of ["none","admission","outcome"] as const){
    const f=fixture(fault);try{
      const response=await f.job();assert.ok(response);
      const result=await response.json() as {execution:{result:string}};
      assert.equal(result.execution.result,fault==="none"?"SUCCESS":fault==="admission"?"REJECTED":"UNKNOWN");
      assert.equal(f.effects(),fault==="admission"?0:1);
      if(fault!=="admission"){assert.equal((await f.job())?.status,409);assert.equal(f.effects(),1);}
      assert.equal(f.auditRows().length,fault==="none"?2:fault==="admission"?0:1);
    }finally{f.sqlite.close();}
  }
});
