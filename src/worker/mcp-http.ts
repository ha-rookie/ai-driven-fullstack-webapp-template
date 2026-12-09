import {createLocalMcpToolCatalog,type LocalMcpEnv} from "./authorization/mcp-tool-catalog";
import type {AuditLogger,RequestContext} from "./audit/types";

const path="/api/local/mcp";
const error=(status:number,code:string)=>Response.json({error:code},{status,headers:{"cache-control":"no-store"}});
/** Optional Local-only protocol adapter. No SDK or credential access on other routes.
 * SDK owns negotiation/framing and body limits; the shared catalog owns authorization.
 * All registered tools are fixed server-side, never supplied by the caller. */
export async function handleLocalMcpHttp(request:Request,env:LocalMcpEnv,ctx:RequestContext,
  audit:AuditLogger):Promise<Response|null>{
  const url=new URL(request.url);
  if(url.pathname!==path)return null;
  if(env.RUNTIME_ENVIRONMENT!=="local"||env.WORKHUB_MCP_ENABLED!=="true"||env.WORKHUB_DEMO_MODE==="false"||
    !["http:","https:"].includes(url.protocol)||!["localhost","127.0.0.1","[::1]"].includes(url.hostname))return error(404,"not_found");
  if(request.method!=="POST")return new Response(null,{status:405,headers:{allow:"POST","cache-control":"no-store"}});
  if(url.search||url.hash||url.username||url.password)return error(400,"invalid_input");
  const origin=request.headers.get("origin");
  if(request.headers.get("host")!==url.host||request.headers.has("cookie")||
    (origin!==null&&origin!==url.origin))return error(403,"forbidden");
  try{
    const catalog=createLocalMcpToolCatalog(request,env,ctx,audit);
    const listing=await catalog.list();
    if(listing.kind==="error"){
      if(listing.code==="unauthorized")return new Response(null,{status:401,headers:{"www-authenticate":"Bearer","cache-control":"no-store"}});
      return error(listing.code==="unavailable"?503:403,listing.code);
    }
    const {createMcpHandler,McpServer,fromJsonSchema}=await import("@modelcontextprotocol/server");
    const handler=createMcpHandler(()=>{
      const server=new McpServer({name:"workhub-local",version:"1.0.0"},{capabilities:{tools:{}}});
      for(const tool of listing.tools){
        server.registerTool(tool.name,{
          description:tool.description,inputSchema:fromJsonSchema(tool.inputSchema),
          outputSchema:fromJsonSchema(tool.outputSchema),annotations:{readOnlyHint:tool.risk==="read",destructiveHint:false,openWorldHint:false,idempotentHint:false},
          _meta:{"workhub/toolVersion":tool.version,"workhub/risk":tool.risk,...(tool.name==="workhub.travel.createDraft"?{"workhub/humanReviewBeforeSubmit":true}:tool.risk==="write"?{"workhub/humanApprovalRequired":true}:{})},
        },async args=>{
          const result=await catalog.call(tool.name,args);
          if(result.kind==="error")return {isError:true,content:[{type:"text",text:result.code+
            (result.retryAfterSeconds===undefined?"":"; retryAfterSeconds="+result.retryAfterSeconds)}]};
          if(!result.result||typeof result.result!=="object"||Array.isArray(result.result))
            return {isError:true,content:[{type:"text",text:"unavailable"}]};
          return {structuredContent:result.result as Record<string,unknown>,
            content:[{type:"text",text:JSON.stringify(result.result)}]};
        });
      }
      return server;
    },{legacy:"stateless",responseMode:"json",maxRequestBodySize:65536});
    const response=await handler.fetch(request);
    const headers=new Headers(response.headers);headers.set("cache-control","no-store");
    return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
  }catch{return error(503,"unavailable");}
}
