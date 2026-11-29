# Deepening a cluster safely

Classify the candidate's dependencies first; the category decides how the deepened module is
tested across its seam.

| Category | What it is | How to deepen and test |
| --- | --- | --- |
| **In-process** | Pure computation, in-memory state, no I/O | Merge and test through the new interface directly. No adapter. |
| **Local-substitutable** | Has a local stand-in (temp directory, in-memory store, loopback server, scripted fake engine) | Test with the stand-in running. The seam stays internal. |
| **Ports & adapters** | Your own service or process across a boundary (child process, IPC, relay) | Define a port at the seam: a production adapter and an in-memory adapter. Logic lives in one deep module. |
| **Mock** | Third-party you don't control (vendor CLIs, provider APIs) | Inject the dependency as a port; tests use a fake adapter. |

## Seam discipline

- Two adapters make a real seam; one is indirection.
- Don't expose internal seams through the interface just because tests use them.

## Tests: replace, don't layer

- Write tests at the deepened module's interface; they assert observable outcomes, not internal
  state, and survive internal refactors.
- Old tests on the shallow pieces become waste once the interface tests exist — delete them in
  the same change, so the suite doesn't pin the old shape.
- For a multi-implementation role (adapters, stores, handlers), one **contract suite** runs every
  implementation against the same expectations; that suite is the seam's real definition.

## Migration

Wide changes go expand → migrate → contract (see `../vrefactor/SKILL.md`): add the deep module
beside the old code, move callers in batches sized by blast radius, then delete the old pieces.
Pin behaviour before moving anything.
