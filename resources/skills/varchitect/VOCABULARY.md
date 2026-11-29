# Design vocabulary

Use these words exactly. Consistent language is the point: don't drift into "component",
"service", "API" or "boundary".

| Term | Meaning |
| --- | --- |
| **Module** | Anything with an interface and an implementation — a function, a class, a file, a subsystem. Scale-agnostic. |
| **Interface** | Everything a caller must know to use the module correctly: types, but also invariants, ordering, error modes, required configuration, performance. Not just the TypeScript `interface` keyword. |
| **Implementation** | The code inside the module. |
| **Depth** | Leverage at the interface: how much behaviour a caller (or test) gets per unit of interface they must learn. **Deep** = lots behind a small interface; **shallow** = the interface is nearly as big as the implementation. |
| **Seam** | A place where behaviour can change without editing there — where a module's interface lives. Where to put it is its own decision. |
| **Adapter** | A concrete thing that fills an interface at a seam (production adapter, test fake). Names the role, not the contents. |
| **Leverage** | What callers get from depth: more capability per thing learned; one implementation pays back across every caller and test. |
| **Locality** | What maintainers get from depth: change, bugs, knowledge and verification concentrate in one place. Fix once, fixed everywhere. |

## Principles

- **Depth is a property of the interface.** A deep module may be built from small internal parts;
  they just aren't part of its interface. Internal seams (for its own tests) are fine; don't leak
  them through the interface.
- **The deletion test.** Delete the module in your head. If complexity vanishes, it was a
  pass-through. If it reappears across N callers, it was earning its keep.
- **The interface is the test surface.** Callers and tests cross the same seam. Needing to test
  past the interface means the module is the wrong shape.
- **One adapter is a hypothetical seam; two adapters are a real one.** Don't add a seam unless
  something actually varies across it (usually production + test).
- **Single owner.** Each fact (a channel's access policy, a path rule, a resolver) has one module
  that owns it; everything else asks that module. A fact kept in several lists will drift.
- **Least caller knowledge.** Prefer the shape that makes callers know less — especially about
  ordering, error modes and configuration.

## Designing for testability

- Accept dependencies; don't construct them inside.
- Return results; keep side effects at the edges.
- A small interface means fewer tests and simpler setup.

## Rejected framings

- Depth as a ratio of implementation lines to interface lines — it rewards padding.
- "Boundary" — overloaded; say seam or interface.
