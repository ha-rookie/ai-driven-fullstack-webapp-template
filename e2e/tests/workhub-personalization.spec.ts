import {expect,test,type Page} from "@playwright/test";
test.use({locale:"ja-JP"});
const endpoint="/api/workhub/personalization";
const login=async(page:Page,persona=/Aoi Employee/u)=>{
 await page.goto("/");
 await page.getByRole("button",{name:"デモユーザを選ぶ"}).click();
 await page.getByRole("dialog",{name:"デモユーザを選ぶ"}).getByRole("button",{name:persona}).click();
 await page.getByRole("button",{name:"ログイン",exact:true}).click();
 await expect(page.locator("#workhub-personalization").getByRole("button",{name:"ショートカットを再取得"})).toBeEnabled();
};
test("#292 authenticated personalization keyboard, bounded requests, separate sessions and document recent",async({page,browser},info)=>{
 const requests:string[]=[];
 page.on("request",r=>{const path=new URL(r.url()).pathname;if(path===endpoint)requests.push(r.method());else if(path==="/api/auth/csrf")requests.push("CSRF");});
 const started=Date.now();await login(page);const bootstrap=Date.now()-started;
 expect(requests.filter(x=>x==="GET").length).toBeGreaterThanOrEqual(1);
 expect(requests.filter(x=>x==="GET").length).toBeLessThanOrEqual(2);
 const launcher=page.getByRole("region",{name:"アプリを探す"});
 const fav=launcher.getByRole("button",{name:"出張申請のお気に入り",exact:true});
 const pin=launcher.getByRole("button",{name:"交通費・経費精算のホームピン留め",exact:true});
 const home=page.locator("#workhub-personalization");
 const favorite=home.getByRole("region",{name:"お気に入り",exact:true});
 const pins=home.getByRole("region",{name:"ホームのピン留め"});
 const recent=home.getByRole("region",{name:"最近使った項目"});
 // Restore test state after an earlier run if necessary.
 if(await fav.getAttribute("aria-pressed")==="true"){await fav.click();await expect(fav).toHaveAttribute("aria-pressed","false");}
 if(await pin.getAttribute("aria-pressed")==="true"){await pin.click();await expect(pin).toHaveAttribute("aria-pressed","false");}
 const before=requests.length,start=Date.now();
 await fav.focus();await fav.press("Space");
 await expect(fav).toHaveAttribute("aria-pressed","true");
 await expect(favorite.getByRole("link",{name:"出張申請",exact:true})).toBeVisible();
 await expect(fav).toBeEnabled();
 expect(requests.slice(before)).toEqual(["CSRF","POST","GET"]);
 const favoriteMs=Date.now()-start;
 const viewFilter=launcher.getByRole("combobox",{name:"表示対象"});
 const beforeFilter=requests.length;
 await viewFilter.selectOption("favorite");
 await expect(launcher.getByRole("link",{name:"出張申請を開く",exact:true})).toBeVisible();
 await expect(launcher.getByRole("link",{name:"交通費・経費精算を開く",exact:true})).toHaveCount(0);
 await viewFilter.selectOption("all");
 expect(requests.length).toBe(beforeFilter);
 await pin.click();await expect(pin).toHaveAttribute("aria-pressed","true");
 await expect(pins.getByRole("link",{name:"交通費・経費精算"})).toBeVisible();
 const travelPin=launcher.getByRole("button",{name:"出張申請のホームピン留め",exact:true});
 if(await travelPin.getAttribute("aria-pressed")==="true"){await travelPin.click();await expect(travelPin).toHaveAttribute("aria-pressed","false");}
 await travelPin.click();await expect(travelPin).toHaveAttribute("aria-pressed","true");
 const up=pins.getByRole("button",{name:"出張申請を上へ",exact:true});
 await up.focus();await up.press("Enter");
 await expect(pins.getByRole("link").first()).toHaveText("出張申請");
 await expect(fav).toBeEnabled();
 // A pre-existing Recent item is not evidence that this open action completed.
 const beforeOpen=requests.length;
 const posted=page.waitForResponse(r=>new URL(r.url()).pathname===endpoint&&r.request().method()==="POST"&&r.request().postDataJSON()?.action==="recent_record");
 const reloaded=page.waitForResponse(r=>new URL(r.url()).pathname===endpoint&&r.request().method()==="GET");
 await launcher.getByRole("link",{name:"文書・ナレッジを開く",exact:true}).click();
 expect((await posted).ok()).toBe(true);expect((await reloaded).ok()).toBe(true);
 await expect(recent.getByRole("link",{name:"文書・ナレッジ",exact:true})).toBeVisible();
 await expect(fav).toBeEnabled();
 expect(requests.slice(beforeOpen)).toEqual(["CSRF","POST","GET"]);
 const beforeRecentFilter=requests.length;
 await viewFilter.selectOption("recent");
 await expect(launcher.getByRole("link",{name:"文書・ナレッジを開く",exact:true})).toBeVisible();
 await viewFilter.selectOption("all");
 await expect(fav).toBeEnabled();
 expect(requests.length).toBe(beforeRecentFilter);
 const doc=page.getByRole("button",{name:"出張と経費精算の手順（デモ）を確認",exact:true});
 await doc.click();await expect(recent.getByRole("link",{name:"出張と経費精算の手順（デモ）"})).toBeVisible();
 const other=await browser.newContext({locale:"ja-JP",viewport:{width:390,height:844}});
 try{
  const second=await other.newPage();await login(second);
  const secondHome=second.locator("#workhub-personalization");
  await expect(secondHome.getByRole("region",{name:"お気に入り",exact:true}).getByRole("link",{name:"出張申請",exact:true})).toBeVisible();
  await expect(secondHome.getByRole("region",{name:"ホームのピン留め"}).getByRole("link",{name:"交通費・経費精算"})).toBeVisible();
  await expect(secondHome.getByRole("region",{name:"最近使った項目"}).getByRole("link",{name:"出張と経費精算の手順（デモ）"})).toBeVisible();
  expect(await secondHome.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
 }finally{await other.close();}
 const foreign=await browser.newContext({locale:"ja-JP"});
 try{const p=await foreign.newPage();await login(p,/Ren Manager/u);await expect(p.locator("#workhub-personalization").getByRole("link",{name:"出張申請",exact:true})).toHaveCount(0);}finally{await foreign.close();}
 await home.getByRole("button",{name:"ショートカットを再取得"}).click();await expect(fav).toBeEnabled();
 if(await fav.getAttribute("aria-pressed")==="true"){await fav.click();await expect(fav).toHaveAttribute("aria-pressed","false");}
 if(await pin.getAttribute("aria-pressed")==="true"){await pin.click();await expect(pin).toHaveAttribute("aria-pressed","false");}
 if(await travelPin.getAttribute("aria-pressed")==="true"){await travelPin.click();await expect(travelPin).toHaveAttribute("aria-pressed","false");}
 const evidence={project:info.project.name,bootstrapMs:bootstrap,favoriteMs,mutationRequests:["CSRF","POST","GET"],separateContext:true};
 console.log("#292_PERSONALIZATION_PERF "+JSON.stringify(evidence));await info.attach("personalization-performance",{body:JSON.stringify(evidence),contentType:"application/json"});
});
test("#292 UI rejects unavailable/denied snapshot and conflict reloads without retry",async({page})=>{
 await login(page);const home=page.locator("#workhub-personalization"),fav=page.getByRole("region",{name:"アプリを探す"}).getByRole("button",{name:"出張申請のお気に入り",exact:true});
 let posts=0,gets=0;
 await page.route("**/api/workhub/personalization",async route=>{
  if(route.request().method()==="POST"){posts++;return route.fulfill({status:409,json:{error:{code:"personalization_conflict"}}});}
  gets++;return route.continue();
 });
 await fav.click();
 await expect(home.getByRole("status").filter({hasText:"状態が変更されたか上限に達しました"})).toBeVisible();
 await expect(fav).toBeEnabled();expect(posts).toBe(1);expect(gets).toBe(1);
 await page.unroute("**/api/workhub/personalization");
 await page.route("**/api/workhub/personalization",route=>route.fulfill({status:403,json:{error:{code:"personalization_forbidden"}}}));
 await home.getByRole("button",{name:"ショートカットを再取得"}).click();
 await expect(home.getByRole("alert")).toBeVisible();await expect(home.getByRole("link")).toHaveCount(0);await expect(fav).toBeDisabled();
 await page.unroute("**/api/workhub/personalization");
 await home.getByRole("button",{name:"ショートカットを再取得"}).click();await expect(fav).toBeEnabled();
});
test("#292 saved view favorite reopens a current owner view through HOME",async({page})=>{
 await login(page);const panel=page.locator("#workhub-data-table"),home=page.locator("#workhub-personalization");
 await expect(panel.getByRole("button",{name:"新規保存"})).toBeEnabled();
 const name="Personalization-#292-view";
 await panel.getByRole("textbox",{name:"保存ビュー名"}).fill(name);
 await panel.getByRole("button",{name:"新規保存"}).click();
 await expect(panel.getByRole("option",{name})).toBeAttached();
 await panel.getByRole("combobox",{name:"保存ビューを選択"}).selectOption({label:name});
 const fav=panel.getByRole("button",{name:name+"のお気に入り",exact:true});
 await fav.click();await expect(fav).toHaveAttribute("aria-pressed","true");
 await panel.getByRole("combobox",{name:"保存ビューを選択"}).selectOption("");
 await home.getByRole("region",{name:"お気に入り",exact:true}).getByRole("button",{name,exact:true}).click();
 await expect(panel.getByRole("combobox",{name:"保存ビューを選択"})).not.toHaveValue("");
 await expect(panel.getByRole("textbox",{name:"保存ビュー名"})).toHaveValue(name);
 await fav.click();await expect(fav).toHaveAttribute("aria-pressed","false");
 await panel.getByRole("button",{name:"削除",exact:true}).click();await expect(panel.getByRole("option",{name})).toHaveCount(0);
});
