# Report format

One HTML file in the OS temp dir; nothing lands in the repo. It loads Tailwind and Mermaid from
CDNs, so it needs a network connection to render (offline it shows unstyled text). Keep Mermaid's
default strict security level. Diagrams carry the weight; prose is sparse and uses the vocabulary terms.

## Scaffold

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Architecture review — {{repo}} — {{date}}</title>
    <script src="https://cdn.tailwindcss.com"></script>
    <script type="module">
      import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
      mermaid.initialize({ startOnLoad: true, theme: "neutral" });
    </script>
    <style>.seam { stroke-dasharray: 4 4; } .leak { stroke: #dc2626; }</style>
  </head>
  <body class="bg-stone-50 text-slate-900 font-sans">
    <main class="max-w-5xl mx-auto px-6 py-12 space-y-12">
      <header><!-- repo, date, scope, legend --></header>
      <section id="candidates" class="space-y-10"><!-- one <article> per candidate --></section>
      <section id="top-recommendation"></section>
    </main>
  </body>
</html>
```

**Header:** repo, date, how the scope was chosen (owner's area or the hotspot list), and a legend:
solid box = module, dashed line = seam, red arrow = leak, thick dark box = deep module.

## Candidate card

- **Title** naming the deepening ("One owner for channel access policy").
- **Badges:** strength (Strong = emerald, Worth exploring = amber, Speculative = slate) and the
  dependency category.
- **Files** in monospace.
- **Before / After** side by side — the centrepiece.
- **Problem** and **Solution**: one sentence each.
- **Evidence** strip: lines · commits (6 mo) · copies or lists · blast radius · tests at the seam.
- **Enforces:** the invariant that becomes impossible to break.
- **Wins:** bullets of six words or fewer ("Tests hit one interface", "Delete 6 copies").
- **Risk / hold** callout (amber) when the overlay holds this area for review, and a decision
  callout when it reopens a recorded decision — only if the friction justifies reopening it.

If a diagram needs a paragraph to be understood, redraw the diagram.

## Diagram patterns (mix them)

- **Mermaid flowchart** for call or dependency mess: colour leaking edges red, the deep module dark.
- **Mermaid sequence** for "before: 6 round-trips, after: 1".
- **Mass diagram:** two rectangles per module — interface height vs implementation height.
  Shallow: nearly equal. Deep: short interface, tall implementation.
- **Cross-section:** stacked bands for the layers a call passes through; after = one thick band.
- **Scatter of copies:** N small boxes doing the same thing in different places → one box.

## Top recommendation

Which candidate first and why — usually the best evidence-to-effort ratio, or the one that makes
the next candidates cheaper.
