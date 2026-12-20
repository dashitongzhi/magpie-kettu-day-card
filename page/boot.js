// Outer sandboxed loader running inside Magpie's official plugin-page frame.
// Because Magpie sets `frame-src 'none'` on static plugin pages, we navigate the
// sandboxed frame itself to the plugin's own local service (`http://127.0.0.1:<port>/card.html`,
// or `magpie.service + "card.html"` under `magpie web`). The iframe's `contentWindow`
// stays the same, so `card.html` keeps speaking Magpie's native `{ magpie: 1 }` bridge.
(async () => {
  const errEl = document.getElementById("err");
  const errMsg = document.getElementById("err-msg");
  try {
    const theme = await magpie.ready;
    let opts = {};
    try { opts = (await magpie.options.get()) || {}; } catch { opts = {}; }
    const port = Number(opts.port) > 0 ? Number(opts.port) : 43839;
    const base = magpie.service || `http://127.0.0.1:${port}/`;
    const qs = new URLSearchParams();
    qs.set("lang", theme.lang || "zh");
    qs.set("dark", theme.dark ? "1" : "0");
    if (theme.wall) qs.set("wall", "1");
    qs.set("_t", String(Date.now()));
    // Pass initial theme tokens in the URL hash (never sent to server) so first paint
    // matches Magpie's exact background/text/card/pane colors with zero flash.
    const hash = `#theme=${encodeURIComponent(JSON.stringify(theme))}`;
    location.replace(`${base}card.html?${qs.toString()}${hash}`);
  } catch (e) {
    errEl.classList.add("show");
    errMsg.textContent = String(e?.message || e);
  }
})();
