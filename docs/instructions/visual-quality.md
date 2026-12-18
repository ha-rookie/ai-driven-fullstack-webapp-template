# Visual Quality — Scoped Instruction

## Applies When
Changing WORKHUB Reference CSS geometry, nested surfaces, responsive layout, labels, controls or their visual regression.

## Scope Hints
`src/workhub.css`, `src/workhub-business.css`, `src/reference/admin/admin-portal.css`, related Browser E2E. Path alone does not authorize changes outside the Issue contract.

## Sources to Read
- Approved Issue Change Contract and [Visual Quality Foundation](../experience/VISUAL_QUALITY_FOUNDATION.md)
- [Theme Appearance](../experience/THEME_APPEARANCE_FOUNDATION.md) and [Localization](../experience/LOCALIZATION_FOUNDATION.md) when relevant
- Applicable Common Template frontend-ui/testing instructions

## Rules
- Inspect the actual existing dimensions, layout and states first. Use the minimal scoped geometry tokens; preserve semantic theme tokens, product-specific freedom and the existing typography/density/elevation unless a verified defect requires a local change.
- Opt in only genuinely equal-inset nested rectangular border boxes. Resolve max(0, outer radius minus parent padding minus parent border width) on the parent using the same lengths for its actual geometry. Independent controls, nonuniform corners, pills and ellipses retain independent geometry.
- Keep the existing operations, focus visibility, readable labels and local scroll; allow natural wrapping and shrinkable grid/flex children. Use existing theme colors for targeted contrasting boundaries.
- Distinguish actual local UI behavior, synthetic GET fixtures and inert CSS probes. Document actual old/new computed values and rationale, not just a screenshot.

## Do Not
- Force one design scale on every product, redefine semantic colors, add shadow layers, blanket clipping or one-character wrapping.
- Add JS radius calculation, new packages, workflows, route/data changes, real environment tests, or change auth/locale/preferences meaning.
- Claim formal ST, whole-app accessibility or an original acceptance result from incomplete evidence.

## Validation / Evidence
Use the existing Browser E2E project and explicit contracted viewports, light/dark, supported ja/en scopes, fixed long labels with actual 200% computed text size, focus/keyboard and contrast/rect/overflow assertions. Preserve draft and preview API budget. Verify the independent original acceptance conditions and required CI at the fixed HEAD; hold merge and downstream adoption at the applicable Human Gate.
