import {expect,test,type Page} from "@playwright/test";
const endpoint="/api/me/notification-preferences";
const login=async(page:Page)=>{
 await page.goto("/");
 await page.getByRole("textbox",{name:"ユーザーID",exact:true}).fill("aoi");
 await page.getByLabel("パスワード",{exact:true}).fill("Workhub-Demo-2026!");
 await page.getByRole("button",{name:"ログイン",exact:true}).click();
 await expect(page.locator(".workhub-portal-layout")).toBeVisible();
};
const open=async(page:Page,english=false)=>{
 await page.locator('button[aria-controls="workhub-notification-center"]').click();
 await page.locator('#workhub-notification-center button[aria-controls="workhub-notification-preferences"]').click();
 const panel=page.locator("#workhub-notification-preferences");
 await expect(panel.getByRole("heading",{name:english?"Notification preferences":"通知の受信設定"})).toBeVisible();
 await expect(panel.locator("[data-notification-version]")).toBeVisible();
 return panel;
};
const globalEmail="全体設定 / メール",workflowEmail="承認・申請 / メール";
test.describe("notification preferences #293",()=>{
 test.use({locale:"ja-JP"});
 test("#293 lazy load, keyboard, saved channel decisions, independent context, conflict and request budget",async({page,browser},info)=>{
  const calls:string[]=[];
  page.on("request",r=>{const path=new URL(r.url()).pathname;if(path===endpoint)calls.push(r.method());else if(path==="/api/auth/csrf")calls.push("CSRF");});
  await login(page);expect(calls.filter(x=>x==="GET")).toHaveLength(0);
  const start=Date.now(),panel=await open(page);const openMs=Date.now()-start;
  expect(calls.filter(x=>x==="GET").length).toBeGreaterThanOrEqual(1);
  expect(calls.filter(x=>x==="GET").length).toBeLessThanOrEqual(2); // StrictMode initial aborted request
  const global=panel.getByRole("combobox",{name:globalEmail,exact:true}),workflow=panel.getByRole("combobox",{name:workflowEmail,exact:true});
  const initialGlobal=await global.inputValue(),initialWorkflow=await workflow.inputValue();
  const save=panel.getByRole("button",{name:"通知設定を保存"});
  const security=panel.locator('[data-category="security"][data-channel="email"]');
  await expect(security).toContainText("必須・ON");await expect(security.getByRole("combobox")).toHaveCount(0);
  const before=calls.length;
  await global.focus();await global.press("Home");await global.press("End");await expect(global).toHaveValue("off");
  await workflow.selectOption("inherit");
  // Force an actual change even if the existing fixture already has both desired choices.
  if(!(await save.isEnabled()))await workflow.selectOption("off");
  const firstSave=Date.now();await save.click();await expect(panel.getByRole("status")).toHaveText("通知設定を保存しました");const saveMs=Date.now()-firstSave;
  expect(calls.slice(before)).toEqual(["CSRF","PATCH"]);
  await expect(security).toHaveAttribute("data-effective","immediate");
  await expect(panel.locator('[data-category="workflow"][data-channel="email"]')).toHaveAttribute("data-effective","disabled");
  const persisted=await workflow.inputValue();
  const other=await browser.newContext({locale:"ja-JP",viewport:{width:390,height:844}});
  try{
   const second=await other.newPage();await login(second);const p2=await open(second);
   await expect(p2.getByRole("combobox",{name:globalEmail,exact:true})).toHaveValue("off");
   await expect(p2.getByRole("combobox",{name:workflowEmail,exact:true})).toHaveValue(persisted);
   await expect(p2.locator('[data-category="security"][data-channel="email"]')).toHaveAttribute("data-effective","immediate");
   expect(await p2.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
   // Stale first session remains open; the second commits a newer version.
   await p2.getByRole("combobox",{name:workflowEmail,exact:true}).selectOption("on");
   await p2.getByRole("button",{name:"通知設定を保存"}).click();await expect(p2.getByRole("status")).toHaveText("通知設定を保存しました");
   await global.selectOption("on");const conflictBefore=calls.length;
   await save.click();await expect(panel.getByRole("alert")).toContainText("別端末で設定が変更されました");
   expect(calls.slice(conflictBefore)).toEqual(["CSRF","PATCH","GET"]);
   await expect(save).toHaveCount(0);
   await panel.getByRole("button",{name:"最新設定を採用（未保存の変更を破棄）"}).click();
   await expect(workflow).toHaveValue("on");await expect(global).toHaveValue("off");
   await expect(save).toBeDisabled();
   await global.selectOption(initialGlobal);await workflow.selectOption(initialWorkflow);
   if(await save.isEnabled()){await save.click();await expect(panel.getByRole("status")).toHaveText("通知設定を保存しました");}
  }finally{await other.close();}
  const result={project:info.project.name,openMs,saveMs,homeGets:0,saveRequests:["CSRF","PATCH"],conflictRequests:["CSRF","PATCH","GET"],separateContext:true};
  console.log("#293_NOTIFICATION_PREFERENCE_PERF "+JSON.stringify(result));await info.attach("notification-preference-performance",{body:JSON.stringify(result),contentType:"application/json"});
  await panel.getByRole("button",{name:"通知設定を閉じる"}).click();await expect(panel).toHaveCount(0);await expect(page.locator('button[aria-controls="workhub-notification-preferences"]')).toBeFocused();
 });
 test("#293 unavailable state not disabled preference; locale and theme reuse",async({page})=>{
  // Simulate saved #288 English/dark response, while keeping the actual notification preference API.
  await page.route("**/api/me/preferences",route=>route.fulfill({status:200,json:{schemaVersion:1,version:1,values:{locale:"en-US",timezone:"Asia/Tokyo",theme:"dark"},updatedAt:"2026-12-05T00:00:00.000Z"}}));
  await page.setViewportSize({width:390,height:844});
  await login(page);
  await page.route("**/api/me/notification-preferences",route=>route.fulfill({status:503,json:{error:{code:"notification_preferences_unavailable"}}}));
  await page.locator('button[aria-controls="workhub-notification-center"]').click();
  await page.locator('button[aria-controls="workhub-notification-preferences"]').click();
  const panel=page.locator("#workhub-notification-preferences");
  await expect(panel.getByRole("alert")).toContainText("This does not mean notifications are off.");
  await expect(panel.getByRole("combobox")).toHaveCount(0);
  await expect(page.locator(".workhub-theme-scope")).toHaveAttribute("data-theme","dark");
  await page.unroute("**/api/me/notification-preferences");
  await panel.getByRole("button",{name:"Reload latest preferences"}).click();
  await expect(panel.getByRole("combobox",{name:"Global preferences / Email"})).toBeEnabled();
  await expect(panel.locator('[data-category="security"][data-channel="email"]')).toContainText("Required · ON");
  expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
 });
});
