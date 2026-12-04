import fs from "node:fs";

const policy = JSON.parse(fs.readFileSync("config/preview-deploy-workflow-policy.json", "utf8"));
const args = new Map(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, "").split("=");
  return [key, rest.join("=") || true];
}));

const fail = (messages) => {
  for (const message of messages) console.error(`[preview-deploy-workflow] ${message}`);
  process.exitCode = 1;
};

const validateRequest = ({ targetSha, confirmation }) => {
  const errors = [];
  if (typeof targetSha !== "string" || targetSha.length !== 40 || !new RegExp(policy.targetShaPattern).test(targetSha)) {
    errors.push("targetSha must be a full 40-character lowercase commit SHA");
  }
  if (confirmation !== policy.requiredConfirmation) {
    errors.push(`confirmation must exactly equal ${policy.requiredConfirmation}`);
  }
  return errors;
};

const validateWorkflowText = (text) => {
  const errors = [];
  if (!/workflow_dispatch\s*:/m.test(text)) errors.push("workflow_dispatch trigger is required");
  for (const trigger of policy.forbiddenTriggers) {
    if (new RegExp(`^\\s*${trigger}\\s*:`, "m").test(text)) errors.push(`forbidden trigger present: ${trigger}`);
  }
  if (!/environment:\s*preview/m.test(text)) errors.push("deploy job must use environment: preview");
  if (!/needs:\s*preflight/m.test(text)) errors.push("deploy job must depend on preflight");
  if (!/actions\/checkout@v4[\s\S]*ref:\s*\$\{\{\s*inputs\.target_sha\s*\}\}/m.test(text)) {
    errors.push("workflow must checkout the explicit target SHA");
  }
  if (!/DEPLOY PREVIEW/.test(text)) errors.push("typed Preview confirmation is missing");
  if (!/CLOUDFLARE_ENV=preview npm run build/m.test(text)) {
    errors.push("Preview environment must be selected at Vite build time");
  }
  if (!/npx wrangler deploy(?:\s|$)/m.test(text)) errors.push("wrangler deploy is missing");
  if (/wrangler deploy[^\n]*--env\s+preview/m.test(text)) {
    errors.push("Vite plugin deploy must not select Preview with wrangler --env");
  }
  if (/--env\s+production/m.test(text)) errors.push("Production Wrangler environment must not be referenced");
  if (/d1 migrations apply/m.test(text)) errors.push("Preview deploy workflow must not execute D1 migrations");
  if (!text.includes(policy.previewDatabaseId)) errors.push("pinned Preview D1 database ID is missing");
  if (!/RUNTIME_ENVIRONMENT:\s*preview/m.test(text)) errors.push("Preview runtime environment label is missing");
  for (const command of policy.requiredValidationCommands) {
    if (!text.includes(command)) errors.push(`required validation command missing: ${command}`);
  }
  for (const secretName of policy.requiredSecretNames) {
    if (!text.includes(`secrets.${secretName}`)) errors.push(`required Preview secret reference missing: ${secretName}`);
  }
  if (/PRODUCTION_/m.test(text)) errors.push("Production secret/config reference must not appear in Preview deploy workflow");

  // Static validation of the maintained two-job workflow, not proof of
  // actual GitHub Environment protection settings.
  const jobs = text.split(/\n  deploy:[ \t]*\n/u);
  const pre = jobs[0] || "", deploy = jobs[1] || "";
  if (jobs.length !== 2 || !/\njobs:\n  preflight:[ \t]*\n/u.test(pre) ||
      !new RegExp("(?:^|\\n)    environment: " + policy.requiredEnvironment + "[ \\t]*\\n","u").test(deploy) ||
      !/(?:^|\n)    needs: preflight[ \t]*\n/u.test(deploy)) errors.push("protected job structure mismatch");
  if (!pre.includes('env:\n  TARGET_SHA: ${{ inputs.target_sha }}\n  CONFIRMATION: ${{ inputs.confirmation }}\n'))
    errors.push("missing fixed input environment bindings");
  const lines = text.split("\n");
  for (let i=0;i<lines.length;i++) {
    const match=/^(\s*)run:\s*(.*)$/u.exec(lines[i]);
    if (!match) continue;
    let body=match[2];
    if (/^[|>][-+]?$/u.test(body.trim())) {
      for (let j=i+1;j<lines.length;j++) {
        if (lines[j].trim() && lines[j].match(/^\s*/u)[0].length<=match[1].length) break;
        body+="\n"+lines[j];
      }
    }
    if (body.includes("$"+"{{")) errors.push("expression interpolation in run is forbidden");
  }
  if (/\bsecrets\s*(?:\.|\[)/u.test(pre)) errors.push("preflight must not reference secrets");
  if (/npx wrangler deploy/u.test(pre)) errors.push("preflight cannot deploy");
  const guard='node -e \'const sha=process.argv[1], c=process.argv[2]; if(sha.length!==40||!/^[a-f0-9]{40}$/.test(sha)||c!=="'+
    policy.requiredConfirmation+'") process.exit(1)\' "$TARGET_SHA" "$CONFIRMATION"';
  const check='run: test "$(git rev-parse HEAD)" = "$TARGET_SHA"';
  const checkout='ref: ${{ inputs.target_sha }}\n          persist-credentials: false';
  const command='npm run deploy:'+policy.requiredEnvironment+
    ':validate -- --target-sha="$TARGET_SHA" --confirmation="$CONFIRMATION"';
  for(const job of [pre,deploy]) {
    const a=job.indexOf(guard),b=job.indexOf(checkout),c=job.indexOf(check),d=job.indexOf(command);
    if(a<0||b<=a||c<=b||d<=c) errors.push("missing ordered request/checkout/SHA/validation guard");
    if(job.split(checkout).length!==2) errors.push("exactly one credential-free pinned checkout per job required");
  }
  if(policy.requiredEnvironment==="production" &&
     (!deploy.includes("secrets.PRODUCTION_SECURITY_SNAPSHOT_JSON") ||
      deploy.indexOf("npm run security:validate")<0 ||
      deploy.indexOf("npm run security:validate")>deploy.indexOf("npx wrangler deploy")))
    errors.push("production security validation must precede deploy in protected job");
  return errors;
};

const selfTest = () => {
  const safeRequest = { targetSha: "a".repeat(40), confirmation: policy.requiredConfirmation };
  if (validateRequest(safeRequest).length) throw new Error("safe request unexpectedly failed validation");
  const unsafeRequest = { targetSha: "main", confirmation: "yes" };
  if (validateRequest(unsafeRequest).length < 2) throw new Error("unsafe request did not fail closed");

  const workflow = fs.readFileSync(policy.workflowPath, "utf8");
  const workflowErrors = validateWorkflowText(workflow);
  if (workflowErrors.length) throw new Error(workflowErrors.join("\n"));


  for (const sha of ["a".repeat(40)+"\n","a".repeat(39),"$(touch /tmp/never)","A".repeat(40)]) {
    if(!validateRequest({...safeRequest,targetSha:sha}).length)throw new Error("unsafe SHA accepted");
  }
  for(const confirmation of [policy.requiredConfirmation+"\n",'"; echo injected; #',"yes"]){
    if(!validateRequest({...safeRequest,confirmation}).length)throw new Error("unsafe confirmation accepted");
  }
  const variants=[
    workflow.replace('run: test "$(git rev-parse HEAD)" = "$TARGET_SHA"','run: test "$(git rev-parse HEAD)" = "${{ inputs.target_sha }}"'),
    workflow.replace('environment: '+policy.requiredEnvironment,'environment: wrong'),
    workflow.replace('needs: preflight','needs: missing'),
    workflow.replace('persist-credentials: false','persist-credentials: true'),
    workflow.replace(/      - name: Validate dispatch request after Human Gate\n        run: \|\n[^\n]*\n/u,''),
    workflow.replace('  preflight:\n','  preflight:\n    env:\n      TEST: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n'),
    workflow.replace('workflow_dispatch:','push:\n  workflow_dispatch:'),
    workflow.replace('npx wrangler deploy','npx wrangler d1 migrations apply DB\n          npx wrangler deploy'),
    workflow.replace('--confirmation="$CONFIRMATION"','--confirmation=$CONFIRMATION'),
  ];
  if(policy.requiredEnvironment==="production")variants.push(workflow.replace("npm run security:validate","echo validation-skipped"));
  for(const [i,changed] of variants.entries()){
    if(changed===workflow||!validateWorkflowText(changed).length)throw new Error("unsafe workflow fixture accepted: "+i);
  }
  console.log("[deploy-workflow-boundary] negative fixtures passed: "+variants.length);
  console.log("[preview-deploy-workflow] self-test passed");
};

if (args.has("self-test")) {
  try {
    selfTest();
  } catch (error) {
    fail([error instanceof Error ? error.message : "unexpected error"]);
  }
} else {
  const errors = validateRequest({
    targetSha: args.get("target-sha"),
    confirmation: args.get("confirmation"),
  });
  if (errors.length) fail(errors);
  else console.log("[preview-deploy-workflow] request validation PASS");
}
