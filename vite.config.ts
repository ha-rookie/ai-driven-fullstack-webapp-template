import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig(({command,mode,isPreview})=>{
  // Only the repository's loopback Browser E2E server opts in.
  // No deployment/build config, remote binding, or process environment import.
  const mcpE2e=command==="serve"&&!isPreview&&mode==="mcp-e2e";
  if(mcpE2e&&(process.env.CLOUDFLARE_ENV||process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH))
    throw Error("MCP E2E requires the default local Worker configuration");
  return {plugins:[react(),cloudflare(mcpE2e?{persistState:{path:".wrangler/mcp-e2e-state"},config:{vars:{
    RUNTIME_ENVIRONMENT:"local",WORKHUB_MCP_ENABLED:"true"
  }}}:undefined)]};
});
