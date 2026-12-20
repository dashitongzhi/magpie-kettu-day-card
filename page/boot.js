// Outer sandboxed loader running inside Magpie's official plugin-page frame.
// Because Magpie sets `frame-src 'none'` on static plugin pages, we navigate the
// sandboxed frame itself to the plugin's own local service (`http://127.0.0.1:<port>/card.html`,
// or `magpie.service + "card.html"` under `magpie web`), just like `page-chat` and
// `magpie-kettu-quotas`.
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
    location.replace(`${base}card.html?${qs.toString()}`);
  } catch (e) {
    errEl.classList.add("show");
    errMsg.textContent = String(e?.message || e);
  }
})();
