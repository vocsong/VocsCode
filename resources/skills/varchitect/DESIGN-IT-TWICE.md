# Design it twice

Your first interface is unlikely to be the best (Ousterhout). Use this when the shape of the
deepened module's interface is the open question.

## 1. Frame the problem for the owner

Write a short explanation: the constraints any interface must satisfy, the dependencies and
their category ([DEEPENING.md](DEEPENING.md)), and a rough sketch that makes the constraints
concrete — a sketch, not a proposal. Show it, then start step 2 straight away; the owner reads
while the designers work.

## 2. Parallel designers

Start 3–4 designers at once, each with a fresh context and a technical brief (files, coupling,
dependency category, what sits behind the seam, the vocabulary in [VOCABULARY.md](VOCABULARY.md)
and the repo glossary path if present, with any newly settled terms). Give each a different
constraint:

1. Minimise the interface: 1–3 entry points, maximum leverage each.
2. Maximise flexibility: many use cases and extension.
3. Optimise the most common caller: make the default case trivial.
4. (If it applies) Ports & adapters for the cross-seam dependencies.

Where available, put designers on **different model families** (see
`../vverify/independent.md` for the CLIs); diversity of models finds different shapes. Say in the
comparison which family produced which design.

Each designer returns: the interface (types, methods, invariants, ordering, error modes); a usage
example; what hides behind the seam; the dependency strategy and adapters; trade-offs.

## 3. Compare and recommend

Present the designs one at a time, then compare them on **depth**, **locality** and **seam
placement**. Be opinionated: recommend one, or a hybrid when parts combine well. The owner's
choice becomes a settled decision in the grill.
