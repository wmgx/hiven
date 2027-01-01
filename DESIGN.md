# hiven UI & Design System

**Status:** active
**Last refreshed:** 2026-11-25 (V4 + shadcn/Base UI + Radix Tokens)

## Source of truth

- Brand / anti-references: `PRODUCT.md`
- Framework vs plugin boundary: `AGENTS.md`
- Design tokens: `src/styles/theme.css`

## Product surfaces (current runtime)

| Surface | Role |
|---------|------|
| System tray | Only always-present entry |
| Global Launcher | Search, params (`ValueChip`), shared result editor; hidden non-activating NSPanel; unified width `728`, content-driven height |
| Host surfaces | Expand in-place: Quick Editor, Settings, Plugins (`728 × 640`) |
| Quick Editor | Monaco; detachable independent window; supports multi-draft split and ⌘K command panel |
| Plugin surface windows | Hosted chrome (`←` back, no extra `×`) + plugin body (`728 × 640`) |
| Toast HUD | Non-activating floating feedback (`host.notify`), content-free |

**Retired / not product:** main workbench window, icon sidebar rail as primary shell, pinned live tools workbench, text-result HUD channel.

## Brand

Quiet, precise, capable. Reliable desktop workbench for text and quick actions.
Avoid: SaaS landing aesthetics, muddy glass, low-contrast hover, turning host into code-review product.

## Visual scheme & UI foundation

- **Component base**: `shadcn/ui` (Base UI variant via `@base-ui/react`) in `src/components/ui/`, shared primitives in `src/ui/`, adapted for plugins through `@hiven/plugin-ui` (`src/plugin-ui.tsx`).
- **Tokens (`src/styles/theme.css`)**: Radix Colors scales (`slate` / `blue` / `red` / `green` / `amber`) for both `[data-theme='light']` and `[data-theme='dark']`; brand blue (`--brand-9`: `#2563eb` light / `#3b74f0` dark) reserved for primary actions and active states; 12-color plugin icon palette.
- **Strict plugin style rule**: plugins must consume theme tokens and `@hiven/plugin-ui` only — zero literal hex/rgb colors, px font sizes, `!important`, or `uppercase` transforms (enforced by `scripts/check-architecture.mjs`).

### Type & icons

- UI: system / Inter; content: JetBrains Mono  
- Icons: Lucide line style  
- Density: ≥12px UI scale (legacy host exceptions tracked downward in `scripts/check-architecture.mjs`)

### Motion

- Launcher open/close: **no animation** (high-frequency path)  
- Feedback ≤150ms; structural 150–250ms  
- Respect `prefers-reduced-motion`

### Launcher list (layout reference)

Raycast-like rows: icon + title/sub, type label / shortcut hint on the right (`↗` for window commands), neutral selected bar, single-line top input (search / command token / Object Block / `ValueChip` params). Mixed icons (app bitmaps + 12-color line icons) OK for discoverability.

## Design principles

1. Task-first; accent only for primary/selection/state  
2. Crisp neutrals over decorative translucency  
3. Product semantics in **plugins**; host chrome stays minimal  
4. Keyboard primary; IME composition must not confirm  
5. Diff / JSON / clipboard-history UI are plugins — not host concepts  

## Components (current)

- Launcher list / footer / clipboard hint row / object block token / `ValueChip` / shared result editor
- Host surface frames (settings, plugins, quick editor)
- Plugin surface shell (`SurfaceShell`, `OutputActions`, `AiSendGate`)
- `@hiven/plugin-ui` primitives for plugins

## Non-goals

- Multi-pane IDE workbench as default form factor  
- Diff product model inside framework public SDK  
- Workflow / automation authoring  
- Global file search, screenshot annotation, window layout widgets  
- Third-party plugin marketplace (for now)  

## Validation

After UI / launcher / plugin-boundary changes:

```bash
npm run check:architecture
npm run check:reachability
npm run test:quality-gate
npm run build
```
