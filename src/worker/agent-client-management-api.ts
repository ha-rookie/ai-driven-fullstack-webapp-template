import {AgentClientLifecycle,decodeAgentGrants,findScopeMembership,resolveHumanActor,
  type ActorGrant,type AgentClientChange} from "./authorization";
import {D1OperationModeStore} from "../infrastructure/d1-operation-mode-store";
import {OperationModeGuard,operationModeRejectionResponse} from "./http/operation-mode";
import {apiErrorResponse,readJsonBody,requireCsrfProtection,csrfGuardFailureResponse} from "./http";
import {resolveWorkhubRuntimeEnvironment,isWorkhubDemoEnabled} from "./workhub-login";
import type {SessionPolicy} from "./auth";
import type {RequestContext} from "./audit";

const route="/api/local/agent-clients";
const scopeId="workhub-company";
const validClient=(v:unknown):v is string=>typeof v==="string"&&/^agent-client-ref-[A-Za-z0-9_-]{1,80}$/u.test(v);
const grants=(raw:unknown):readonly ActorGrant[]|null=>{
  if(!Array.isArray(raw)||raw.length>1)return null;
  const g=decodeAgentGrants(JSON.stringify(raw));
  return g&&g.every(x=>x.scopeId===scopeId&&x.toolId==="example_resource.rename"&&
    x.action==="example_resource:write"&&x.mode==="write")?g:null;
};
function parse(raw:unknown):AgentClientChange|null{
  if(!raw||typeof raw!=="object"||Object.getPrototypeOf(raw)!==Object.prototype)return null;
  const v=raw as Record<string,unknown>;
  if(!validClient(v.clientId))return null;
  const keys=Object.keys(v).sort().join(",");
  if(v.kind==="create"&&keys==="clientId,grants,kind"){
    const g=grants(v.grants);return g?{kind:"create",clientId:v.clientId,grants:g}:null;
  }
  if(v.kind==="replace_grants"&&keys==="clientId,expectedGrants,grants,kind"){
    const before=grants(v.expectedGrants),after=grants(v.grants);
    return before&&after?{kind:"replace_grants",clientId:v.clientId,expectedGrants:before,grants:after}:null;
  }
  if(v.kind==="revoke"&&keys==="clientId,expectedGrants,kind"){
    const before=grants(v.expectedGrants);return before?{kind:"revoke",clientId:v.clientId,expectedGrants:before}:null;
  }
  return null;
}
/** Local Workhub reference only. No public client provisioning, credentials,
 * arbitrary scope, provider control or production administration. */
export async function handleLocalAgentClientManagementApi(request:Request,
  env:{DB:D1Database;RUNTIME_ENVIRONMENT?:string;WORKHUB_DEMO_MODE?:string},
  ctx:RequestContext,sessionPolicy:SessionPolicy):Promise<Response|null>{
  const url=new URL(request.url);
  if(url.pathname!==route)return null;
  const err=(status:number,code:string)=>{
    const res=apiErrorResponse({status,code,message:"Client management request cannot be completed"},ctx.requestId);
    res.headers.set("cache-control","no-store");return res;
  };
  if(!["localhost","127.0.0.1","[::1]"].includes(url.hostname))return err(404,"not_found");
  try{
    const environment=resolveWorkhubRuntimeEnvironment(request,env.RUNTIME_ENVIRONMENT);
    if(environment!=="local"||!isWorkhubDemoEnabled(environment,env.WORKHUB_DEMO_MODE))return err(404,"not_found");
    if(request.method!=="POST")return err(405,"method_not_allowed");
    if(url.search)return err(400,"invalid_request");
    if(request.headers.has("authorization"))return err(403,"forbidden");
    const resolveActor=()=>resolveHumanActor(request,env.DB,new Date(),sessionPolicy);
    const actor=await resolveActor();
    if(!actor)return err(401,"authentication_required");
    if(actor.type!=="human"||(await findScopeMembership(env.DB,actor.userId,scopeId))?.role!=="system_admin")
      return err(403,"forbidden");
    const csrf=await requireCsrfProtection(request);
    if(!csrf.allowed)return csrfGuardFailureResponse(csrf,ctx.requestId);
    const mode=await new OperationModeGuard(new D1OperationModeStore(env.DB,environment),
      {environment,retryAfterSeconds:30}).check(request);
    if(!mode.allowed)return operationModeRejectionResponse(mode,ctx.requestId);
    const body=await readJsonBody(request,{maxBytes:4096});
    if(!body.ok)return err(body.status,body.code);
    const command=parse(body.value);
    if(!command)return err(400,"invalid_request");
    const service=new AgentClientLifecycle({db:env.DB,environment,managementScopeId:scopeId,resolveActor});
    const result=await service.change(command,ctx);
    if(result!=="changed")return err(result==="denied"?403:409,result);
    return Response.json({clientId:command.clientId,result},{headers:{"cache-control":"no-store"}});
  }catch{return err(503,"client_change_unconfirmed");}
}
