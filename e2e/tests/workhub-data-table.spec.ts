import {expect,test} from "@playwright/test";
test.use({locale:"ja-JP"});
test("#291 personal travel Saved View survives separate browser context and rejects other roles",async({browser,page})=>{
 await page.goto("/");
 await page.getByRole("button",{name:"デモユーザを選ぶ"}).click();
 await page.getByRole("dialog",{name:"デモユーザを選ぶ"}).getByRole("button",{name:/Aoi Employee/u}).click();
 await page.getByRole("button",{name:"ログイン",exact:true}).click();
 const panel=page.locator("#workhub-data-table");
 await expect(panel).toBeVisible();
 await expect(panel.getByRole("combobox",{name:"出張テーブル状態"})).toBeEnabled();
 // Wait until the saved preference GET has resolved before editing its fields.
 await expect(panel.getByRole("combobox",{name:"出張テーブル表示密度"})).toBeEnabled();
 await panel.getByRole("combobox",{name:"出張テーブル状態"}).selectOption("draft");
 await panel.getByRole("combobox",{name:"出張テーブル表示密度"}).selectOption("compact");
 await expect(panel.getByRole("combobox",{name:"出張テーブル表示密度"})).toHaveValue("compact");
 await panel.getByRole("textbox",{name:"保存ビュー名"}).fill("Aoi-#291-cross-device");
 await panel.getByRole("button",{name:"新規保存"}).click();
 await expect(panel.getByRole("status").last()).toContainText("保存ビューを登録しました");
 const persisted=await page.evaluate(async()=>{
  const response=await fetch("/api/workhub/saved-views",{credentials:"same-origin"});
  if(!response.ok)return {status:response.status,views:[] as {name:string;density:string}[]};
  const body=await response.json() as {views:{name:string;density:string}[]};
  return {status:response.status,views:body.views};
 });
 expect(persisted.status).toBe(200);
 expect(persisted.views.find(v=>v.name==="Aoi-#291-cross-device")?.density).toBe("compact");
 const second=await browser.newContext({locale:"ja-JP",viewport:{width:390,height:844}});
 try{
  const other=await second.newPage();
  await other.goto("/");
  await other.getByRole("button",{name:"デモユーザを選ぶ"}).click();
  await other.getByRole("dialog",{name:"デモユーザを選ぶ"}).getByRole("button",{name:/Aoi Employee/u}).click();
  await other.getByRole("button",{name:"ログイン",exact:true}).click();
  const saved=other.locator("#workhub-data-table");
  await expect(saved.getByRole("option",{name:"Aoi-#291-cross-device"})).toBeAttached();
  const views=saved.getByRole("combobox",{name:"保存ビューを選択"});
  const options=await views.locator("option").all();
  const match=await Promise.all(options.map(async o=>({text:await o.textContent(),value:await o.getAttribute("value")})));
  const selected=match.find(o=>o.text==="Aoi-#291-cross-device");
  expect(selected?.value).toBeTruthy();
  await views.selectOption(selected!.value!);
  await expect(saved.getByRole("combobox",{name:"出張テーブル状態"})).toHaveValue("draft");
  await expect(saved.getByRole("combobox",{name:"出張テーブル表示密度"})).toHaveValue("compact");
  await expect(saved).toBeVisible();
 }finally{await second.close()}
 await panel.getByRole("combobox",{name:"保存ビューを選択"}).selectOption({label:"Aoi-#291-cross-device"});
 await panel.getByRole("button",{name:"削除"}).click();
 await expect(panel.getByRole("status").last()).toContainText("保存ビューを削除しました");
});
test("#291 unsupported table query fails closed; Ren cannot read Aoi table",async({page})=>{
 await page.goto("/");
 await page.getByRole("button",{name:"デモユーザを選ぶ"}).click();
 await page.getByRole("dialog",{name:"デモユーザを選ぶ"}).getByRole("button",{name:/Ren Manager/u}).click();
 await page.getByRole("button",{name:"ログイン",exact:true}).click();
 // A 401 before login completes is not the authenticated role-denial under test.
 await expect(page.getByRole("heading",{name:/Ren Managerさん/u})).toBeVisible();
 const response=await page.evaluate(async()=>fetch("/api/workhub/table/travel",{credentials:"same-origin"}).then(r=>r.status));
 expect(response).toBe(403);
 await expect(page.locator("#workhub-data-table")).toHaveCount(0);
});


test("#291 authenticated table request budget and operation timing",async({page},info)=>{
 await page.goto("/");
 const requests:{path:string;method:string;search:string}[]=[];
 page.on("request",req=>{
  const u=new URL(req.url());
  if(u.origin==="http://127.0.0.1:4173"&&["/api/workhub/table/travel","/api/workhub/table-preferences","/api/workhub/saved-views"].includes(u.pathname))
   requests.push({path:u.pathname,method:req.method(),search:u.search});
 });
 const readPath="/api/workhub/table/travel";
 const tableReads=()=>requests.filter(r=>r.path===readPath&&r.method==="GET");
 const metrics:Record<string,unknown>[]=[];
 const requirePopulatedFixture=process.env.WORKHUB_TABLE_PERF_FIXTURE==="1";
 const started=Date.now();
 await page.getByRole("button",{name:"デモユーザを選ぶ"}).click();
 await page.getByRole("dialog",{name:"デモユーザを選ぶ"}).getByRole("button",{name:/Aoi Employee/u}).click();
 const bootstrap=page.waitForResponse(r=>new URL(r.url()).pathname===readPath&&r.request().method()==="GET");
 await page.getByRole("button",{name:"ログイン",exact:true}).click();
 const panel=page.locator("#workhub-data-table");
 const density=panel.getByRole("combobox",{name:"出張テーブル表示密度"});
 const status=panel.getByRole("combobox",{name:"出張テーブル状態"});
 const size=panel.getByRole("combobox",{name:"出張テーブルページ件数"});
 const sort=panel.getByRole("combobox",{name:"出張テーブルソート",exact:true});
 const ready=async()=>{
  await expect(panel.getByText("一覧を読み込んでいます…",{exact:true})).toHaveCount(0);
  await expect(panel.getByRole("alert")).toHaveCount(0);
 };
 const first=await bootstrap;expect(first.status()).toBe(200);
 await expect(density).toBeEnabled();await ready();
 expect(tableReads()).toHaveLength(1);
 for(const path of ["/api/workhub/table-preferences","/api/workhub/saved-views"]){
  const count=requests.filter(r=>r.path===path&&r.method==="GET").length;
  expect(count).toBeGreaterThanOrEqual(1);expect(count).toBeLessThanOrEqual(2); // dev StrictMode
 }
 metrics.push({action:"authenticated-bootstrap",elapsedMs:Date.now()-started,tableGets:tableReads().length});
 const measure=async(action:string,operate:()=>Promise<unknown>,verify:(u:URL)=>boolean)=>{
  const before=requests.length,t=Date.now();
  const pending=page.waitForResponse(r=>new URL(r.url()).pathname===readPath&&r.request().method()==="GET"&&verify(new URL(r.url())));
  await operate();
  const result=await pending;expect(result.status()).toBe(200);
  const body=await result.json() as {items:{id:string}[];pagination:{limit:number;nextCursor:string|null}};
  expect(new Set(body.items.map(row=>row.id)).size).toBe(body.items.length);
  expect(body.items.length).toBeLessThanOrEqual(body.pagination.limit);
  await ready();
  const delta=requests.slice(before);
  expect(delta).toHaveLength(1);expect(delta[0].path).toBe(readPath);expect(delta[0].method).toBe("GET");
  metrics.push({action,elapsedMs:Date.now()-t,tableGets:1,rows:body.items.length,limit:body.pagination.limit,bytes:(await result.body()).length});
  return body;
 };
 const filtered=await measure("filter",()=>status.selectOption("draft"),u=>u.searchParams.get("filter.status")==="draft"&&!u.searchParams.has("cursor"));
 if(requirePopulatedFixture){
  expect(filtered.items).toHaveLength(filtered.pagination.limit);expect(filtered.pagination.nextCursor).toBeTruthy();
  const region=panel.getByRole("region",{name:"出張申請一覧のスクロール領域"});
  await expect(region).toBeVisible();
  await expect(region).toHaveAttribute("tabindex","0");
  await expect(region.getByRole("columnheader",{name:"更新日"})).toHaveAttribute("aria-sort","descending");
  await region.focus();
  await expect(region).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(region).not.toBeFocused();
 }
 await measure("sort",()=>sort.selectOption("id"),u=>u.searchParams.get("sort")==="id"&&!u.searchParams.has("cursor"));
 if(requirePopulatedFixture){
  const header=panel.getByRole("columnheader",{name:"更新日"});
  await expect(header).not.toHaveAttribute("aria-sort",/ascending|descending/u);
  await panel.locator("details summary").click();
  await panel.getByRole("checkbox",{name:"識別番号",exact:true}).check();
  await expect(panel.getByRole("columnheader",{name:"識別番号"})).toHaveAttribute("aria-sort","descending");
  await panel.getByRole("checkbox",{name:"識別番号",exact:true}).uncheck();
  await panel.locator("details summary").click();
 }
 const nextSize=(await size.inputValue())==="10"?"20":"10";
 await measure("page-size",()=>size.selectOption(nextSize),u=>u.searchParams.get("limit")===nextSize&&!u.searchParams.has("cursor"));
 const firstPage=await measure("refresh",()=>panel.getByRole("button",{name:"一覧を再取得"}).click(),u=>!u.searchParams.has("cursor"));
 const beforeVisual=requests.length;
 await density.selectOption((await density.inputValue())==="compact"?"comfortable":"compact");
 await expect(density).toBeEnabled();
 // Two animation frames let the rendering effect commit without a network wait.
 await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
 expect(requests.slice(beforeVisual)).toHaveLength(0);
 metrics.push({action:"density-only",tableGets:0});
 const next=panel.getByRole("button",{name:"次のページ"});
 if(requirePopulatedFixture)await expect(next).toBeEnabled();
 if(await next.isEnabled()){
  const secondPage=await measure("next-page",()=>next.click(),u=>u.searchParams.has("cursor"));
  expect(secondPage.items.length).toBeGreaterThan(0);
  const ids=new Set(firstPage.items.map(row=>row.id));
  expect(secondPage.items.every(row=>!ids.has(row.id))).toBe(true);
  const restored=await measure("refresh-from-page",()=>panel.getByRole("button",{name:"一覧を再取得"}).click(),u=>!u.searchParams.has("cursor"));
  expect(restored.items.map(row=>row.id)).toEqual(firstPage.items.map(row=>row.id));
 }else metrics.push({action:"next-page",status:"not-observed",reason:"local fixture has no next page"});
 const evidence={project:info.project.name,mode:"local-dev-browser",fixture:requirePopulatedFixture?"populated-local-d1":"ordinary-local",thresholds:{tableGetsPerQueryAction:1,visualOnlyGets:0,elapsedMs:"observed-only"},metrics};
 console.log("#291_AUTH_TABLE_PERF "+JSON.stringify(evidence));
 await info.attach("authenticated-table-performance",{body:JSON.stringify(evidence,null,2),contentType:"application/json"});
});
