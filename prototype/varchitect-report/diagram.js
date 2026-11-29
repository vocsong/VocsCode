// Diagram engine shared by every direction. No Mermaid, no CDN: HTML boxes laid out in rows,
// edges drawn in an SVG overlay after layout. Themed only through CSS custom properties:
// --dg-ink --dg-muted --dg-line --dg-box --dg-box-border --dg-deep --dg-deep-ink --dg-leak
// --dg-leak-bg --dg-radius --dg-font
(function () {
  const CSS = `
  .dg{position:relative;font:600 12.5px/1.25 var(--dg-font,system-ui);color:var(--dg-ink,#1b2733)}
  .dg-rows{position:relative;z-index:1;display:flex;flex-direction:column;gap:34px}
  .dg-row{display:flex;gap:12px;justify-content:center}
  .dg-node{flex:1 1 0;max-width:220px;min-height:44px;display:flex;flex-direction:column;justify-content:center;
    text-align:center;padding:8px 10px;background:var(--dg-box,#fff);border:1px solid var(--dg-box-border,#c9d2da);
    border-radius:var(--dg-radius,6px)}
  .dg-node small{display:block;font-weight:500;font-size:11px;color:var(--dg-muted,#5b6b78);margin-top:2px}
  .dg-node.deep{background:var(--dg-deep,#16302d);color:var(--dg-deep-ink,#f2fbf8);border:2px solid var(--dg-deep,#16302d);max-width:300px}
  .dg-node.deep small{color:inherit;opacity:.75}
  .dg-node.leak{background:var(--dg-leak-bg,#fff3f2);border-color:var(--dg-leak,#c0392b)}
  .dg-node.leak small{color:var(--dg-leak,#c0392b)}
  .dg svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible;z-index:0}
  .dg path{fill:none;stroke:var(--dg-line,#8796a3);stroke-width:1.4}
  .dg path.leak{stroke:var(--dg-leak,#c0392b);stroke-width:2}
  .dg path.seam{stroke-dasharray:4 4}
  .dg-mass{display:flex;gap:18px;justify-content:center;align-items:flex-end;min-height:150px;padding-top:6px}
  .dg-mod{display:flex;flex-direction:column;align-items:center;gap:6px;font-weight:600}
  .dg-mod .bars{display:flex;flex-direction:column;width:68px}
  .dg-mod .if{background:var(--dg-box,#fff);border:1px solid var(--dg-box-border,#c9d2da);border-bottom:0;border-radius:var(--dg-radius,6px) var(--dg-radius,6px) 0 0}
  .dg-mod .im{background:var(--dg-deep,#16302d);border-radius:0 0 var(--dg-radius,6px) var(--dg-radius,6px)}
  .dg-mod.shallow .im{background:var(--dg-line,#8796a3)}
  .dg-key{display:flex;gap:10px;justify-content:center;margin-top:10px;font-weight:500;font-size:11px;color:var(--dg-muted,#5b6b78)}
  .dg-key i{display:inline-block;width:10px;height:10px;margin-right:4px;vertical-align:-1px;border-radius:2px}`;
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

  function flow(el, d) {
    el.innerHTML = `<div class="dg"><svg aria-hidden="true"></svg><div class="dg-rows">${d.rows
      .map((r) => `<div class="dg-row">${r.map((n) =>
        `<div class="dg-node ${n.kind || ""}" data-id="${esc(n.id)}">${esc(n.label)}${n.sub ? `<small>${esc(n.sub)}</small>` : ""}</div>`).join("")}</div>`)
      .join("")}</div></div>`;
    const root = el.firstChild, svg = root.querySelector("svg");
    const draw = () => {
      const o = root.getBoundingClientRect();
      const box = (id) => root.querySelector(`[data-id="${window.CSS.escape(id)}"]`).getBoundingClientRect();
      let defs = `<defs>${["line", "leak"].map((k) => `<marker id="dg-${k}-${uid}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L8,4 L0,8 z" style="fill:var(--dg-${k},${k === "leak" ? "#c0392b" : "#8796a3"});stroke:none"/></marker>`).join("")}</defs>`;
      svg.innerHTML = defs + (d.edges || []).map((e) => {
        const a = box(e.from), b = box(e.to);
        const x1 = a.left + a.width / 2 - o.left, y1 = a.bottom - o.top;
        const x2 = b.left + b.width / 2 - o.left, y2 = b.top - o.top - 2;
        const my = (y1 + y2) / 2;
        const k = e.kind || "call";
        return `<path class="${k}" d="M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}" marker-end="url(#dg-${k === "leak" ? "leak" : "line"}-${uid})"/>`;
      }).join("");
    };
    const uid = Math.random().toString(36).slice(2, 7);
    requestAnimationFrame(draw);
    new ResizeObserver(draw).observe(root);
  }

  function mass(el, d) {
    // Fixed px-per-unit so a Before and an After mass diagram share one scale.
    const scale = 7;
    el.innerHTML = `<div class="dg"><div class="dg-mass">${d.modules.map((m) => {
      const shallow = m.iface / (m.iface + m.impl) > 0.3;
      return `<div class="dg-mod ${shallow ? "shallow" : ""}"><div class="bars"><div class="if" style="height:${m.iface * scale}px"></div><div class="im" style="height:${m.impl * scale}px"></div></div>${esc(m.label)}</div>`;
    }).join("")}</div><div class="dg-key"><span><i style="border:1px solid var(--dg-box-border,#c9d2da)"></i>interface</span><span><i style="background:var(--dg-deep,#16302d)"></i>implementation</span></div></div>`;
  }

  window.renderDiagram = (el, d) => (d.type === "mass" ? mass : flow)(el, d);
})();
