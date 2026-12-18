# Visual Quality Foundation (#859)

## Scope and ownership

This is the WORKHUB Reference's reusable geometry and visual regression contract, not a product-wide fixed design system. Common Template frontend/UI and testing guardrails remain authoritative. [Theme Appearance](THEME_APPEARANCE_FOUNDATION.md) owns semantic colors and theme resolution (#290); [Localization](LOCALIZATION_FOUNDATION.md) owns supported locales and the existing preview boundary (#289). #355's design candidates and #585's color semantics remain separate. Do not change auth, permissions, preferences, data, print or deployment contracts to improve appearance.

## Inventory and decisions (A1)

The adopted values are existing Reference values. A downstream project may choose its own scale with its own contract and evidence.

| Geometry / quality | Existing Reference | Adoption |
| --- | --- | --- |
| Control | Admin filter 8px; WORKHUB button/field 9px | radius-control-compact / radius-control |
| Independent card | Search result 10px; persona/request 12px; Home 15px | radius-card-compact / radius-card / radius-home-card |
| Panel | Search, request history, Admin 14px | radius-panel |
| Overlay | Hero and Persona Dialog 18px; mobile dialog 18/18/0/0 | radius-overlay; preserve asymmetric corners |
| Spacing | Result/persona 12px; search 18px; request/Admin card 20px; Admin panel/quick actions 24px; desktop dialog 28px | space-card, space-panel-compact, space-panel, space-panel-wide, space-overlay; keep other local insets |
| Border | Existing 1px geometry; semantic colors separately | border-width; do not redefine colors |
| Typography, density, alignment | Existing type sizes, weight, grid, rhythm and readable label wrapping | retain; local min-width/wrapping only, no global font or density scale |
| Elevation | Existing shadows / borders | retain; no added shadows |
| Target | Existing 44px mobile field/reference target; primary buttons 48px | target-min: 44px for representative controls, not a universal NFR |

Token names have the prefix `--workhub-`. They live on `.workhub-theme-scope`, independent of the light/dark semantic color declarations. No new fixed colors, global selectors or runtime dependencies.

## Concentric surfaces (A2)

For a rectangular parent with equal corner radius R, equal padding P and border width B, a directly nested surface whose border box occupies the parent's content box has radius:

```css
max(0px, calc(var(--workhub-concentric-radius) -
             var(--workhub-concentric-padding) -
             var(--workhub-concentric-border)))
```

Opt in by applying `.workhub-concentric-surface` to the parent and `.workhub-concentric-inner` to its direct child. Set the three lengths on that parent when the defaults (18px, 0px, 1px) do not fit. The CSS uses the same lengths for actual parent geometry and resolves the inner radius on that parent. Leave the child at the equal inset; do not add another margin or subtract its own border. Each opted-in nested parent owns its inputs. No JavaScript or half-radius floor. Zero is valid.

| R / P / B (px) | Inner radius (px) |
| --- | --- |
| 16 / 4 / 1 | 11 |
| 16 / 0 / 0 | 16 |
| 12 / 12 / 1 | 0 |
| 12 / 20 / 1 | 0 |
| 16 / 8 / 1 (dynamic parent override) | 7 |
| Hero 18 / 0 / 1 | 17 |

The Home hero image and its overlay are actual non-interactive inner surfaces; both use 17px and retain the existing hero clipping. Do not apply clipping to generic opted-in surfaces, focus rings or interactive controls. An independent button/input/card/list item, pill, ellipse, uneven inset, or asymmetric bottom sheet is not a concentric pair: keep its own geometry. In particular, the Persona Dialog keeps its mobile bottom corners square; persona cards do not become zero-radius even when parent padding exceeds its radius.

## Representative application (A3)

| Surface | Old -> new, rationale |
| --- | --- |
| Home hero | 18px outer unchanged; inner image/overlay 0 -> 17px, matching border inset |
| Home card/quick actions | 15px and existing padding preserved via tokens |
| Search/results, My Requests | 14px panels with 18/20px padding; 10/12px result/card radii preserved; shrink/wrap content rather than clip; result secondary text uses existing semantic muted foreground |
| Persona Dialog | 18px desktop, 18/18/0/0 mobile preserved; persona cards 12px independent; long name/hint and mobile ID wrap; mobile close becomes at least 44px |
| Theme / branded Travel | 9px control, existing 48px primary action; shrink to container, maintain draft; strengthen enabled field border and visible focus against existing light field fill; mobile fields minimum 44px |
| Admin Audit | 14px panel, 24px padding, 8px filters preserved; semantic muted label/border and mobile min-height; retain internal table scroll |

Check desktop 1280x800 and widths 360x800, 390x844, 430x932, light/dark, ja-JP/en-US on existing localized reference/table and explicitly saved Home locale. Preview locale does not translate all screens. Natural Japanese wrapping and breaking a genuinely overlong word are acceptable; avoid unnecessary single-character English lines, clipping and unintended horizontal document overflow (at most 1px rounding). Tables intended to scroll do so in their own wrapper. Check targeted representative normal text >= 4.5:1, large text >= 3:1 and visible control boundaries/focus >= 3:1 against their adjacent surface. Keep keyboard Tab/Enter/Escape and existing disabled/readonly semantics. No blanket WCAG or full-device certification. 200% check means doubling actual computed font size on fixed synthetic labels; not equivalent to all browser or OS zoom behavior.

## Regression and acceptance (A4–A5)

Use `e2e/tests/workhub-visual-quality.spec.ts` in the existing Browser E2E workflow (desktop Chromium project includes explicit narrow viewports). Separate actual local demo UI/keyboard operations from inert CSS fixtures and synthetic saved preference GETs. Computed CSS, rects, overflow, contrast and keyboard assertions are the regression evidence; do not promote environment-dependent full-screen images to a golden source. If screenshots are needed use inert fixture crops and the existing failure-artifact path. No real data, persisted synthetic preferences, business writes, new workflow or test dependency. Existing Theme/locale preview request budget, draft, auth, API, Local D1, print and error regression must remain intact.

Collect one normal PR's validate, Secret Detection and applicable Browser E2E evidence, compare existing unit/Work Selection/Browser counts and build CSS/JS against the existing evidence; distinguish HTTP path N/A and separate formal ST (#694). No unnecessary successful rerun. Record original #859 five conditions separately, not just implementation activity. A passing PR is not approval, merge, or formal Close. After separately authorized fixed-HEAD merge, share only adoption conditions, exceptions and validation method with downstream life-log under its own approval; no downstream code, priority or Focus changes. Keep unmet acceptance Open.
