# Interface modes

Settings → Appearance → **Interface** picks how the window is laid out: **Standard**, or the
minimalist **Zen** layout. It is a separate choice from the color theme, and View in the menu bar
and the command palette ("Switch to the … interface") switch it too.

**Standard** is the full layout: a labelled sidebar, the session header, the side panel and the
File / Edit / View / Help menu bar.

**Zen** — one calm column. Chrome stays quiet until it is reached for.

- Sessions are a rail of dots. Hovering the rail (or tabbing into it) slides the full list open
  over the conversation.
- The conversation is one centered column and the composer is a floating pill. Its secondary
  controls appear when you point at it or tab into them; Send never hides.
- The side panel mirrors the session rail on the right edge as one series of icons. Hovering it,
  or tabbing or typing into it, slides out a drawer over the conversation that shows one view at a
  time.
- Either side can be pinned open. A pinned side owns its room and the column moves out of its way.
  Pins are kept per window, so they survive a restart.
- The title bar folds File / Edit / View / Help into one menu button, and Settings becomes an icon
  rail. Labels the layout drops become tooltips, so no destination disappears.

In either mode, **Ctrl+click** a sidebar session (**Command+click** on Mac) to open it on the right.

## How it is built

- Zen is CSS over the **standard** component tree (`src/renderer/src/ui-zen.css`, scoped to
  `:root[data-ui='zen']`), so a switch changes one attribute and remounts nothing.
- React reads the mode (`src/renderer/src/ui-mode.ts`) only where the layout needs different markup.
- A change to a component Zen restyles has to hold in Zen too: the `interface-modes` rule in
  `scripts/check-policy.json` selects `tests/e2e.ui-modes.test.ts`.
