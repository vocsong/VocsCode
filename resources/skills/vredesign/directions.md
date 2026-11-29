# Building design directions

## Genuinely different

Directions must differ **structurally** — layout, information hierarchy, the primary affordance,
what's visible by default — not just colour, spacing or icon choice. If two drafts come out alike,
redo one with an explicit constraint ("no sidebar", "everything inline", "progressive disclosure").

Useful axes to spread directions across:
- density: compact power-user vs spacious and guided;
- placement: inline vs panel vs overlay;
- disclosure: everything visible vs on demand;
- emphasis: what the eye should land on first.

## Cheap to build

- Enough code to screenshot honestly — real components, realistic data — nothing more.
- Variants live on the same route behind a switcher (a query parameter or a dev-only toggle) so they
  are captured with identical data; keep the switcher out of production builds.
- No shared layout code between variants — sharing pulls them back towards each other.
- Actions point at stubs; no backend changes for a prototype.

## Presenting

Same window size, same data, same modes for every shot. Name each direction by its idea ("Inline
first", "Quiet panel"), not by number.
