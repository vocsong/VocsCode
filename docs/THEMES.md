# Themes

A color theme is two independent choices, both under *Settings → Appearance → Color theme* (the **View → Theme** menu item opens it):

- **Mode**: **System**, **Light** or **Dark**. System follows the OS and switches live when the OS does.
- **Palette**: one of twenty color families. Every palette has a light and a dark variant, so the mode carries across every palette switch, and any palette works with System.

| Family | Palette | Description |
| --- | --- | --- |
| Neutral | **Default** | The signature Vocs palette: neutral grays with an indigo accent. |
| | **Graphite** | Pure grayscale chrome; color only where it carries meaning. |
| | **Slate** | Cool blue-gray surfaces with a dusty periwinkle accent. |
| | **Stone** | Warm putty grays with a terracotta accent. |
| Cool | **Midnight** | Calm navy with a clear azure accent. |
| | **Abyss** | Deep ocean blue with an aqua accent. |
| | **Fjord** | Nordic slate-blue with a soft frost accent. |
| | **Admiral** | Navy hull, parchment text and brass fittings. |
| Nature | **Evergreen** | Pine-forest greens with a jade accent. |
| | **Meadow** | Soft sage with a fresh leaf-green accent. |
| | **Lagoon** | Tropical teal water with a coral accent. |
| | **Citrine** | Olive-tinted neutrals with a citron accent. |
| Warm | **Ember** | Charcoal with a glowing ember-orange accent. |
| | **Cappuccino** | Coffee-house browns with a caramel accent. |
| | **Solarium** | Sun-warmed sand with a deep teal ink accent. |
| | **Claret** | Wine-cellar reds with a soft rose accent. |
| Vivid | **Ultraviolet** | Deep violet with a lavender accent. |
| | **Blossom** | Muted petal tones with a peony-pink accent. |
| | **Dusk** | Twilight plum-gray with an orchid accent. |
| | **Nebula** | Indigo space with a cyan glow, subtly animated. |

**Nebula** is the animated palette. All of its motion stops under `prefers-reduced-motion`.

## Design rules

The palettes are built for long sessions of reading transcripts, diffs and terminal output. Every variant was derived in OKLCH from one recipe, and `tests/themes.test.ts` holds all forty to it.

- **Status means the same thing everywhere.** Green, amber, red, blue, purple and cyan sit on fixed hue anchors in every palette, so a palette never changes what a badge means.

## How it's built

- A palette is data rather than a stylesheet. Adding a palette means adding one entry with both variants to `src/shared/themes.ts`.
- Of the three attributes `src/renderer/src/theme.ts` keeps on `<html>`, `data-scheme` (the mode resolved against the OS) is the only one the CSS reads.
- Interface size is a zoom because the chrome's type is authored in fixed pixels. A zoom scales it without breaking the layout.
- The **Text & fonts** choices are defined in `src/shared/typography.ts` and held by `tests/typography.test.ts`.
