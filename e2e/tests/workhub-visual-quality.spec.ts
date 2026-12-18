import { expect, test, type Locator, type Page } from "@playwright/test";

const viewports = [
  { width: 1280, height: 800 },
  { width: 360, height: 800 },
  { width: 390, height: 844 },
  { width: 430, height: 932 },
] as const;
const locales = ["ja-JP", "en-US"] as const;
const themes = ["light", "dark"] as const;

async function login(page: Page, persona: RegExp) {
  await page.getByRole("button", { name: "デモユーザを選ぶ" }).click();
  await page.getByRole("dialog", { name: "デモユーザを選ぶ" })
    .getByRole("button", { name: persona }).click();
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
}

async function noPageOverflow(page: Page) {
  expect(await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
}

async function fits(locator: Locator) {
  await expect(locator).toBeVisible();
  const measured = await locator.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return { left: rect.left, right: rect.right, viewport: document.documentElement.clientWidth,
      overflow: el.scrollWidth - el.clientWidth };
  });
  expect(measured.left).toBeGreaterThanOrEqual(-1);
  expect(measured.right).toBeLessThanOrEqual(measured.viewport + 1);
  expect(measured.overflow).toBeLessThanOrEqual(1);
}

async function target(locator: Locator) {
  const rect = await locator.boundingBox();
  expect(rect).not.toBeNull();
  expect(rect!.height).toBeGreaterThanOrEqual(44);
  expect(rect!.width).toBeGreaterThanOrEqual(44);
}

async function contrast(locator: Locator, kind: "text" | "border" | "focus", min: number) {
  const measurement = await locator.evaluate((el, mode) => {
    const css = getComputedStyle(el);
    const foreground = mode === "text" ? css.color : mode === "border" ? css.borderTopColor : css.outlineColor;
    // Resolve the nearest opaque surface. For inset focus / field borders,
    // compare with the control fill; labels with transparent backgrounds
    // instead use their actual containing surface.
    let surface: Element | null = el;
    let background = "";
    while (surface) {
      const color = getComputedStyle(surface).backgroundColor;
      if (color.startsWith("rgb(")) { background = color; break; }
      surface = surface.parentElement;
    }
    const luminance = (color: string) => {
      const channels = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
      if (channels.length !== 3) throw new Error("Expected an opaque RGB surface: " + color);
      return channels.map(value => {
        const c = value / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    };
    const a = luminance(foreground);
    const b = luminance(background);
    return { foreground, background, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
  }, kind);
  expect(measurement.ratio, JSON.stringify(measurement)).toBeGreaterThanOrEqual(min);
  return measurement;
}

async function visibleKeyboardFocus(locator: Locator) {
  await expect(locator).toBeFocused();
  await expect(locator).toHaveCSS("outline-style", "solid");
  await expect(locator).toHaveCSS("outline-width", "3px");
  await contrast(locator, "focus", 3);
}

for (const viewport of viewports) {
  test("#859 Home actual UI + saved locale fixture, " + viewport.width + "px", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-chromium", "Explicit contracted viewport matrix in PR project");
    test.setTimeout(90_000);
    await page.setViewportSize(viewport);
    let savedLocale: typeof locales[number] = "ja-JP";
    let savedTheme: typeof themes[number] = "light";
    const calls: string[] = [];
    await page.route("**/api/me/preferences", route => {
      calls.push(route.request().method());
      if (route.request().method() !== "GET") return route.abort();
      return route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ schemaVersion: 1, version: 4, values: { locale: savedLocale, theme: savedTheme } }) });
    });
    await page.goto("/");
    await login(page, /Aoi Employee/u);
    const surface = page.locator(".workhub-theme-scope");
    const hero = page.locator(".workhub-home-hero");
    const choice = page.locator("#workhub-theme-choice");
    const language = page.locator("#workhub-language-choice");
    const purpose = page.locator("#workhub-travel-purpose");
    const mutations: string[] = [];
    page.on("request", req => {
      if (req.method() !== "GET" && new URL(req.url()).pathname.startsWith("/api/workhub/"))
        mutations.push(req.method() + " " + new URL(req.url()).pathname);
    });
    for (const locale of locales) {
      savedLocale = locale;
      savedTheme = locale === "ja-JP" ? "light" : "dark";
      if (locale === "en-US") await page.reload();
      await expect(choice).toBeEnabled();
      await expect(language).toHaveValue(locale);
      await expect(hero.locator(".workhub-home-hero-copy")).toHaveAttribute("lang", locale);
      await expect(surface).toHaveAttribute("data-theme", savedTheme);
      await expect(hero).toHaveCSS("border-top-left-radius", "18px");
      await expect(hero.locator("img")).toHaveCSS("border-top-left-radius", "17px");
      const heroGeometry = await hero.evaluate(el => {
        const parent = el.getBoundingClientRect();
        const image = el.querySelector("img")!.getBoundingClientRect();
        return { overlay: getComputedStyle(el, "::after").borderTopLeftRadius,
          inset: [image.left - parent.left, image.top - parent.top, parent.right - image.right, parent.bottom - image.bottom] };
      });
      expect(heroGeometry.overlay).toBe("17px");
      for (const inset of heroGeometry.inset) expect(inset).toBeCloseTo(1, 0);
      await purpose.fill("synthetic-unsaved-859");
      const startingCalls = calls.length;
      const startingUrl = page.url();
      for (const theme of themes) {
        await choice.selectOption(theme);
        // Existing unsaved language preview changes reference/table, not the
        // saved Home greeting. The actual hero locale was verified above.
        await language.selectOption(locale === "ja-JP" ? "en-US" : "ja-JP");
        await expect(page.locator("#workhub-locale-reference")).toHaveAttribute("lang", locale === "ja-JP" ? "en-US" : "ja-JP");
        await language.selectOption(locale);
        await expect(surface).toHaveAttribute("data-theme", theme);
        await expect(page.locator("#workhub-locale-reference")).toHaveAttribute("lang", locale);
        await expect(page.locator("#workhub-data-table")).toHaveAttribute("lang", locale);
        await expect(purpose).toHaveValue("synthetic-unsaved-859");
        await expect(page.locator("#workhub-travel-form")).toHaveCSS("border-top-left-radius", "15px");
        await expect(page.locator("#workhub-my-requests")).toHaveCSS("border-top-left-radius", "14px");
        await expect(choice).toHaveCSS("border-top-left-radius", "9px");
        await expect(purpose).toHaveCSS("border-top-left-radius", "9px");
        await fits(hero);
        await fits(choice);
        await fits(purpose);
        await contrast(choice, "text", 4.5);
        await contrast(choice, "border", 3);
        await contrast(purpose, "text", 4.5);
        await contrast(purpose, "border", 3);
        // Ensure an actual unsaved preview exists even when theme equals saved.
        await language.selectOption(locale === "ja-JP" ? "en-US" : "ja-JP");
        await choice.focus();
        await page.keyboard.press("Tab");
        const save = page.locator("#workhub-theme-reference").getByRole("button", { name: "表示設定を保存" });
        await visibleKeyboardFocus(save);
        await language.selectOption(locale);
        await page.locator("#workhub-travel-form .workhub-primary-button").focus();
        await page.keyboard.press("Shift+Tab");
        await visibleKeyboardFocus(purpose);
        if (viewport.width < 600) {
          await target(choice);
          await target(purpose);
          await target(page.locator("#workhub-travel-form .workhub-primary-button"));
        }
        await noPageOverflow(page);
        expect(page.url()).toBe(startingUrl);
        expect(calls.length).toBe(startingCalls);
        expect(mutations).toEqual([]);

        const search = page.getByRole("search");
        await search.getByRole("textbox", { name: "WORKHUBを検索" }).fill("出張");
        await search.getByRole("combobox", { name: "検索カテゴリ" }).selectOption("documents");
        await search.getByRole("button", { name: "検索", exact: true }).click();
        const result = page.getByRole("region", { name: "検索結果", exact: true })
          .getByRole("link", { name: /^出張と経費精算の手順（デモ）/u });
        await expect(result).toBeVisible();
        await expect(page.locator(".workhub-search-panel")).toHaveCSS("border-top-left-radius", "14px");
        await expect(result).toHaveCSS("border-top-left-radius", "10px");
        await fits(result);
        await contrast(result.locator("strong"), "text", 4.5);
        if (await result.locator("span").count()) await contrast(result.locator("span"), "text", 4.5);
        await noPageOverflow(page);
        expect(mutations).toEqual([]);
      }
    }
    expect(calls.every(method => method === "GET")).toBe(true);
  });
}

for (const viewport of [viewports[0], viewports[1]]) {
  for (const theme of themes) {
    test("#859 Persona and Admin actual controls, " + viewport.width + "px " + theme, async ({ page }, info) => {
      test.skip(info.project.name !== "desktop-chromium", "Explicit contracted viewport matrix in PR project");
      test.setTimeout(60_000);
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: theme });
      await page.route("**/api/me/preferences", route => route.request().method() === "GET"
        ? route.fulfill({ status: 200, contentType: "application/json",
          body: JSON.stringify({ schemaVersion: 1, version: 4, values: { theme, locale: "ja-JP" } }) })
        : route.abort());
      await page.goto("/");
      const opener = page.getByRole("button", { name: "デモユーザを選ぶ" });
      await opener.click();
      const dialog = page.getByRole("dialog", { name: "デモユーザを選ぶ" });
      const close = dialog.getByRole("button", { name: "閉じる" });
      await expect(dialog).toHaveCSS("border-top-left-radius", "18px");
      await expect(dialog).toHaveCSS("border-top-right-radius", "18px");
      await expect(dialog).toHaveCSS("border-bottom-left-radius", viewport.width < 600 ? "0px" : "18px");
      await expect(dialog).toHaveCSS("border-bottom-right-radius", viewport.width < 600 ? "0px" : "18px");
      await expect(dialog.locator(".workhub-persona-card").first()).toHaveCSS("border-top-left-radius", "12px");
      await fits(dialog);
      await contrast(close, "border", 3);
      if (viewport.width < 600) await target(close);
      await close.focus();
      await page.keyboard.press("Tab");
      await visibleKeyboardFocus(dialog.locator(".workhub-persona-card").first());
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await opener.click();
      const kai = dialog.getByRole("button", { name: /Kai Admin/u });
      await kai.focus();
      await page.keyboard.press("Enter");
      await expect(dialog).toHaveCount(0);
      await page.getByRole("button", { name: "ログイン", exact: true }).click();
      await expect(page.locator(".workhub-home-hero")).toBeVisible();
      await page.goto("/admin");
      await expect(page.locator(".workhub-theme-scope")).toHaveAttribute("data-theme", theme);
      const panel = page.getByRole("region", { name: "監査ログ", exact: true });
      const category = panel.getByRole("combobox", { name: "Category" });
      const submit = panel.getByRole("button", { name: "絞り込む" });
      await expect(panel).toHaveCSS("border-top-left-radius", "14px");
      await expect(category).toHaveCSS("border-top-left-radius", "8px");
      await expect(submit).toBeEnabled();
      await expect(submit).toHaveCSS("border-top-left-radius", "8px");
      await contrast(panel.locator(".admin-audit-filters label").nth(1), "text", 4.5);
      await contrast(category, "border", 3);
      await contrast(category, "text", 4.5);
      await contrast(submit, "border", 3);
      await category.focus();
      await page.keyboard.press("Tab");
      await visibleKeyboardFocus(panel.getByRole("combobox", { name: "Outcome" }));
      await fits(category);
      if (viewport.width < 600) { await target(category); await target(submit); }
      // An empty audit list is valid; validate real wrapper if populated.
      const wrap = panel.locator(".admin-audit-table-wrap");
      if (await wrap.count()) {
        await expect(wrap).toHaveCSS("overflow-x", "auto");
        const bounds = await wrap.boundingBox();
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width + 1);
      }
      await noPageOverflow(page);
    });
  }
}

test("#859 inert equal-inset geometry and actual 200% fixed text enlargement", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop-chromium", "Explicit contracted viewport");
  await page.setViewportSize(viewports[1]);
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  await expect(page.locator(".workhub-theme-scope")).toHaveAttribute("data-theme", "light");
  await page.evaluate(() => {
    const root = document.querySelector(".workhub-theme-scope");
    if (!root) throw new Error("Missing real theme scope");
    const host = document.createElement("section");
    host.id = "visual-quality-fixture";
    host.style.width = "min(320px, 100%)";
    host.style.margin = "0 auto";
    for (const [radius, padding, border] of [[16, 4, 1], [16, 0, 0], [12, 12, 1], [12, 20, 1]]) {
      const outer = document.createElement("div");
      outer.className = "workhub-concentric-surface";
      outer.style.setProperty("--workhub-concentric-radius", radius + "px");
      outer.style.setProperty("--workhub-concentric-padding", padding + "px");
      outer.style.setProperty("--workhub-concentric-border", border + "px");
      const inner = document.createElement("div");
      inner.className = "workhub-concentric-inner";
      inner.style.height = "32px";
      outer.appendChild(inner);
      host.appendChild(outer);
    }
    const independent = document.createElement("button");
    independent.className = "workhub-secondary-button";
    independent.type = "button";
    independent.textContent = "Independent";
    host.lastElementChild!.appendChild(independent);
    const panel = document.createElement("div");
    panel.className = "workhub-my-requests";
    for (const label of ["Review the travel request before submitting the final report",
      "長い固定の日本語ラベルで申請内容と確認事項を表示します"]) {
      const item = document.createElement("div");
      item.className = "workhub-my-request-item";
      const span = document.createElement("span");
      span.textContent = label;
      item.appendChild(span);
      panel.appendChild(item);
    }
    host.appendChild(panel);
    root.appendChild(host);
  });
  const parents = page.locator("#visual-quality-fixture .workhub-concentric-surface");
  async function check(index: number, r: number, p: number, b: number, expected: number) {
    const parent = parents.nth(index);
    await expect(parent).toHaveCSS("border-top-left-radius", r + "px");
    await expect(parent).toHaveCSS("border-top-width", b + "px");
    await expect(parent).toHaveCSS("padding-left", p + "px");
    const inner = parent.locator(".workhub-concentric-inner");
    for (const corner of ["top-left", "top-right", "bottom-left", "bottom-right"])
      await expect(inner).toHaveCSS("border-" + corner + "-radius", expected + "px");
    const rect = await parent.evaluate(el => {
      const outside = el.getBoundingClientRect();
      const inside = el.firstElementChild!.getBoundingClientRect();
      return [inside.left - outside.left, inside.top - outside.top, outside.right - inside.right];
    });
    for (const inset of rect) expect(inset).toBeCloseTo(p + b, 0);
  }
  await check(0, 16, 4, 1, 11);
  await check(1, 16, 0, 0, 16);
  await check(2, 12, 12, 1, 0);
  await check(3, 12, 20, 1, 0);
  await parents.first().evaluate(el => (el as HTMLElement).style.setProperty("--workhub-concentric-padding", "8px"));
  await check(0, 16, 8, 1, 7);
  await expect(page.locator("#visual-quality-fixture button")).toHaveCSS("border-top-left-radius", "9px");
  const labels = page.locator("#visual-quality-fixture .workhub-my-request-item span");
  const samples = await labels.evaluateAll(elements => elements.map(el => {
    const node = el as HTMLElement;
    const normal = parseFloat(getComputedStyle(node).fontSize);
    node.style.fontSize = normal * 2 + "px";
    const rect = node.getBoundingClientRect();
    const range = document.createRange();
    const text = node.firstChild!;
    const lines = new Map<number, string>();
    for (let i = 0; i < text.textContent!.length; i++) {
      range.setStart(text, i);
      range.setEnd(text, i + 1);
      const char = range.getBoundingClientRect();
      const key = Math.round(char.top);
      lines.set(key, (lines.get(key) ?? "") + text.textContent![i]);
    }
    return { normal, enlarged: parseFloat(getComputedStyle(node).fontSize),
      overflow: node.scrollWidth - node.clientWidth, width: rect.width,
      lines: [...lines.values()] };
  }));
  for (const sample of samples) {
    expect(sample.enlarged).toBeCloseTo(sample.normal * 2);
    expect(sample.overflow).toBeLessThanOrEqual(1);
    expect(sample.width).toBeGreaterThan(0);
    expect(sample.lines.length).toBeGreaterThan(1);
  }
  expect(samples[0].lines.every(line => line.trim().length > 1)).toBe(true);
  for (const theme of themes) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator(".workhub-theme-scope")).toHaveAttribute("data-theme", theme);
    await contrast(labels.first(), "text", 3);
    await contrast(labels.nth(1), "text", 3);
    await noPageOverflow(page);
  }
  await info.attach("visual-quality-computed-text", { contentType: "application/json", body: JSON.stringify(samples) });
});
