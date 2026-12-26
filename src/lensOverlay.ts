/**
 * The Lens overlay: a self-contained script (no dependencies, shadow DOM) that the local Lens server hands to your own dev
 * site. Pick an element, see its colour, size, spacing and radius against your tokens, snap an off-token value to the nearest
 * token or pin a note. Every edit goes to the local server, which queues it in .maddox/lens-edits.json for your agent.
 * It never changes your page's styles or your source files.
 */
export function overlayScript(serverUrl: string, token: string): string {
  return `(function () {
  if (window.__maddoxLens) return;
  window.__maddoxLens = true;
  var SERVER = ${JSON.stringify(serverUrl)};
  var TOKEN = ${JSON.stringify(token)};
  var PROPS = [
    { css: "color", label: "Text colour", kind: "color", role: "text" },
    { css: "background-color", label: "Background", kind: "color", role: "bg" },
    { css: "font-size", label: "Font size", kind: "font-size" },
    { css: "padding-top", label: "Padding top", kind: "spacing" },
    { css: "padding-left", label: "Padding left", kind: "spacing" },
    { css: "border-radius", label: "Radius", kind: "radius" }
  ];

  function api(method, path, body) {
    return fetch(SERVER + path, {
      method: method,
      headers: { "content-type": "application/json", "x-maddox-token": TOKEN },
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      if (r.status === 204) return null;
      return r.json().then(function (j) {
        if (!r.ok) throw new Error(j.error || "Request failed (" + r.status + ")");
        return j;
      });
    });
  }

  var host = document.createElement("div");
  host.id = "maddox-lens-host";
  host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;margin:0;padding:0;border:0;";
  var root = host.attachShadow({ mode: "open" });
  root.innerHTML =
    '<style>' +
    '.panel,.launch,.btn,textarea{font:13px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--fg)}' +
    '*{box-sizing:border-box}' +
    '.btn{pointer-events:auto;cursor:pointer;background:var(--btn);border:1px solid var(--btn-bd);border-radius:7px;padding:6px 10px}' +
    '.btn:hover{border-color:var(--ok);background:var(--btn-hover)}' +
    '.btn:disabled{opacity:.55;cursor:default}' +
    '.launch{position:fixed;right:16px;bottom:16px;display:flex;gap:6px;align-items:center}' +
    '.btn.primary{background:#2ee6b8;border-color:#1fcfa3;color:#04231c;font-weight:600}' +
    '.btn.primary:hover{background:#5af0cc;border-color:#1fcfa3}' +
    '.launch .btn{box-shadow:0 1px 3px rgba(10,14,18,.22)}' +
    '.launch .on{box-shadow:0 0 0 3px rgba(46,230,184,.4),0 1px 3px rgba(10,14,18,.22)}' +
    '.box{position:fixed;border:2px solid var(--ring-accent);background:var(--box-fill);pointer-events:none;display:none}' +
    '.panel{pointer-events:auto;position:fixed;right:16px;bottom:60px;width:340px;max-height:calc(100vh - 84px);overflow:auto;background:var(--bg);-webkit-backdrop-filter:blur(18px) saturate(1.2);backdrop-filter:blur(18px) saturate(1.2);border:1px solid var(--edge);border-radius:10px;padding:12px;display:none;box-shadow:0 0 0 1px var(--hair),0 10px 32px var(--drop)}' +
    '.panel h4{margin:0 0 8px;font-size:13px;font-weight:600;word-break:break-all}' +
    '.row{display:grid;grid-template-columns:96px 1fr;gap:4px 8px;padding:6px 0;border-top:1px solid var(--line)}' +
    '.row .v{font-family:ui-monospace,Menlo,monospace;word-break:break-all}' +
    '.ok{color:var(--ok)}.warn{color:var(--warn)}.dim{color:var(--dim)}.err{color:var(--err)}' +
    'textarea{width:100%;background:var(--field);border:1px solid var(--btn-bd);border-radius:7px;padding:6px;font:inherit;margin-top:8px}' +
    '.msg{margin-top:8px}' +
    '.tabs{display:flex;gap:4px;margin:-2px 0 10px}' +
    '.tab{pointer-events:auto;cursor:pointer;background:none;border:0;color:var(--dim);font:inherit;padding:4px 9px;border-radius:6px}' +
    '.tab:hover{color:var(--fg)}' +
    '.tab.cur{background:var(--btn);color:var(--fg);font-weight:600}' +
    '.item{padding:8px 0;border-top:1px solid var(--line)}' +
    '.itemtop{display:flex;justify-content:space-between;gap:8px;align-items:baseline}' +
    '.chip{font:600 10px/1 system-ui,sans-serif;text-transform:uppercase;letter-spacing:.05em}' +
    '.small{padding:3px 8px;margin-top:6px;font-size:12px}' +
    '.pre{margin:8px 0;padding:8px;max-height:230px;overflow:auto;white-space:pre;font:10.5px/1.55 ui-monospace,Menlo,monospace;background:var(--field);border:1px solid var(--btn-bd);border-radius:7px}' +
    '</style>' +
    '<div class="box"></div>' +
    '<div class="panel"></div>' +
    '<div class="launch"><button class="btn primary toggle">Lens</button></div>';
  document.documentElement.appendChild(host);

  // The panel is a cool frosted vellum. On light pages it is a slightly deeper blue-grey so it separates from the page; on dark pages it is lighter. Text stays dark on both, so it is always clear.
  var ON_LIGHT = { "--bg": "rgba(216,224,235,.8)", "--fg": "#0f1720", "--dim": "#4b5766", "--line": "rgba(15,23,32,.12)", "--btn": "rgba(255,255,255,.58)", "--btn-bd": "rgba(15,23,32,.2)", "--btn-hover": "rgba(255,255,255,.85)", "--field": "rgba(255,255,255,.55)", "--edge": "rgba(255,255,255,.75)", "--hair": "rgba(15,23,32,.14)", "--drop": "rgba(15,23,32,.2)", "--ok": "#047857", "--warn": "#8f5509", "--err": "#b42318", "--ring-accent": "#047857", "--box-fill": "rgba(4,120,87,.08)" };
  var ON_DARK = { "--bg": "rgba(240,244,249,.9)", "--fg": "#0f1720", "--dim": "#566272", "--line": "rgba(15,23,32,.12)", "--btn": "rgba(255,255,255,.62)", "--btn-bd": "rgba(15,23,32,.2)", "--btn-hover": "rgba(255,255,255,.88)", "--field": "rgba(255,255,255,.6)", "--edge": "rgba(255,255,255,.8)", "--hair": "rgba(15,23,32,.16)", "--drop": "rgba(0,0,0,.35)", "--ok": "#047857", "--warn": "#8f5509", "--err": "#b42318", "--ring-accent": "#2ee6b8", "--box-fill": "rgba(46,230,184,.1)" };
  function pageIsLight() {
    var nodes = [document.body, document.documentElement];
    for (var i = 0; i < nodes.length; i++) {
      var m = getComputedStyle(nodes[i]).backgroundColor.match(/rgba?\\(([^)]+)\\)/);
      if (!m) continue;
      var v = m[1].split(",").map(parseFloat);
      if (v.length > 3 && v[3] < 0.5) continue;
      return (0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]) / 255 > 0.5;
    }
    return true;
  }
  function applyTone() {
    var pal = pageIsLight() ? ON_LIGHT : ON_DARK;
    for (var k in pal) host.style.setProperty(k, pal[k]);
  }
  applyTone();

  var box = root.querySelector(".box");
  var panel = root.querySelector(".panel");
  var toggle = root.querySelector(".toggle");
  var active = false;
  var selected = null;
  var tab = "inspect";
  var queueCount = 0;
  var tabButtons = {};
  var body;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function describe(node) {
    var classes = Array.prototype.slice.call(node.classList);
    var tag = node.tagName.toLowerCase();
    var name = tag + classes.slice(0, 2).map(function (c) { return "." + c; }).join("") + (classes.length > 2 ? "..." : "");
    var h = 5381;
    var full = tag + "." + classes.join(".");
    for (var i = 0; i < full.length; i++) h = ((h * 33) ^ full.charCodeAt(i)) >>> 0;
    // The id carries a short hash of all the classes, so two elements that share their first classes never collide.
    return { tag: tag, classes: classes, name: name, id: name.replace(/[^a-zA-Z0-9._-]/g, "") + "-" + h.toString(36) };
  }

  // Inspect, Queue and MCP: the same three views as the Lens playground, but fed by your own project.
  var tabs = el("div", "tabs");
  [["inspect", "Inspect"], ["queue", "Queue"], ["mcp", "MCP"]].forEach(function (t) {
    var b = el("button", "tab", t[1]);
    b.addEventListener("click", function () { showTab(t[0]); });
    tabs.appendChild(b);
    tabButtons[t[0]] = b;
  });
  body = el("div");
  panel.appendChild(tabs);
  panel.appendChild(body);

  function paintTabs() {
    Object.keys(tabButtons).forEach(function (k) {
      tabButtons[k].classList.toggle("cur", k === tab);
      if (k === "queue") tabButtons[k].textContent = "Queue" + (queueCount ? " " + queueCount : "");
    });
  }

  function refreshCount() {
    return api("GET", "/edits").then(function (r) {
      queueCount = r.total;
      toggle.textContent = "Lens" + (r.total ? " \\u00b7 " + r.total + " queued" : "");
      paintTabs();
      return r;
    }).catch(function () { toggle.textContent = "Lens (server offline)"; });
  }

  function showError(err) {
    body.textContent = "";
    body.appendChild(el("div", "err", err.message));
  }

  function showTab(name) {
    tab = name;
    applyTone();
    panel.style.display = "block";
    paintTabs();
    if (name === "queue") renderQueue();
    else if (name === "mcp") renderMcp();
    else if (selected) renderInspect(selected);
    else { body.textContent = ""; body.appendChild(el("div", "dim", "Click any element on the page to inspect it.")); }
  }

  function setActive(on) {
    active = on;
    toggle.classList.toggle("on", on);
    if (on) { showTab(tab); }
    else { box.style.display = "none"; panel.style.display = "none"; selected = null; }
  }
  toggle.addEventListener("click", function () { setActive(!active); });

  function inHost(e) { return e.composedPath().indexOf(host) !== -1; }

  document.addEventListener("mousemove", function (e) {
    if (!active) return;
    if (inHost(e)) { box.style.display = "none"; return; }
    var t = e.target;
    if (!(t instanceof Element)) return;
    var r = t.getBoundingClientRect();
    box.style.cssText = "display:block;left:" + r.left + "px;top:" + r.top + "px;width:" + r.width + "px;height:" + r.height + "px;";
  }, true);

  document.addEventListener("click", function (e) {
    if (!active || inHost(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.target instanceof Element) select(e.target);
  }, true);

  function locate(node, prop) {
    var computed = prop ? getComputedStyle(node).getPropertyValue(prop.css) : "";
    return api("POST", "/locate", { classes: describe(node).classes, values: computed ? [computed] : [] }).then(function (r) { return r.candidates; });
  }

  function confidenceText(c) {
    return c.file + ":" + c.line + (c.confidence === "classes" ? " (matched by classes)" : " (matched by value only, check it)");
  }

  function select(node) {
    selected = node;
    tab = "inspect";
    showTab("inspect");
  }

  function renderQueue() {
    body.textContent = "";
    body.appendChild(el("div", "dim", "Loading..."));
    refreshCount().then(function (r) {
      if (!r) return;
      body.textContent = "";
      if (!r.edits.length) {
        body.appendChild(el("div", "dim", "Nothing queued yet. Snap a value or pin a note and it appears here."));
        return;
      }
      r.edits.forEach(function (e) {
        var item = el("div", "item");
        var top = el("div", "itemtop");
        top.appendChild(el("span", "v", e.file + ":" + e.line));
        top.appendChild(el("span", "chip " + (e.status === "applied" ? "ok" : e.status === "pending" ? "warn" : "dim"), e.status));
        item.appendChild(top);
        item.appendChild(el("div", "dim", e.elementName));
        item.appendChild(el("div", "v", e.kind === "token-snap" ? e.property + ": " + e.before + " -> " + e.token : "note: " + (e.note || e.after)));
        var rm = el("button", "btn small", "Remove");
        rm.addEventListener("click", function () {
          api("DELETE", "/edits/" + encodeURIComponent(e.id)).then(function () { renderQueue(); }).catch(showError);
        });
        item.appendChild(rm);
        body.appendChild(item);
      });
      body.appendChild(el("div", "dim msg", "Your agent clears each one with resolve_visual_edit once the source uses the token."));
    }).catch(showError);
  }

  function renderMcp() {
    body.textContent = "";
    body.appendChild(el("div", "dim", "Loading..."));
    refreshCount().then(function (r) {
      if (!r) return;
      body.textContent = "";
      body.appendChild(el("div", "", "What your agent reads from the list_visual_edits MCP tool. It makes each change in your source, then calls resolve_visual_edit."));
      var json = JSON.stringify({ total: r.total, edits: r.edits }, null, 2);
      body.appendChild(el("div", "pre", json));
      var copy = el("button", "btn", "Copy JSON");
      copy.addEventListener("click", function () {
        var done = function () { copy.textContent = "Copied"; setTimeout(function () { copy.textContent = "Copy JSON"; }, 1500); };
        if (navigator.clipboard) navigator.clipboard.writeText(json).then(done, function () {});
      });
      body.appendChild(copy);
    }).catch(showError);
  }

  function renderInspect(node) {
    var info = describe(node);
    body.textContent = "";
    body.appendChild(el("h4", "", info.name));
    var msg = el("div", "msg dim", "");

    PROPS.forEach(function (prop) {
      var value = getComputedStyle(node).getPropertyValue(prop.css);
      if (!value || value === "rgba(0, 0, 0, 0)" || value === "0px") return;
      var row = el("div", "row");
      row.appendChild(el("div", "dim", prop.label));
      var cell = el("div");
      cell.appendChild(el("div", "v", value));
      var status = el("div", "dim", "checking...");
      cell.appendChild(status);
      row.appendChild(cell);
      body.appendChild(row);

      api("POST", "/lookup", { value: value, kind: prop.kind, role: prop.role }).then(function (r) {
        if (r.matched) {
          status.className = "ok";
          status.textContent = "on-token: " + r.nearestToken;
        } else if (r.nearestToken) {
          status.className = "warn";
          status.textContent = "off-token. nearest: " + r.nearestToken + " (" + r.nearestValue + ") ";
          var snap = el("button", "btn primary", "Snap to " + r.nearestToken);
          snap.addEventListener("click", function () {
            snap.disabled = true;
            locate(node, prop).then(function (cands) {
              if (!cands.length) throw new Error("Could not find this value in your source, so there is nowhere to record the change.");
              var c = cands[0];
              return api("POST", "/edits", {
                kind: "token-snap", elementName: info.name, elementId: info.id, file: c.file, line: c.line,
                property: prop.css, before: c.literal || value, token: r.nearestToken
              }).then(function () {
                msg.className = "msg ok";
                msg.textContent = "Queued " + prop.css + " -> " + r.nearestToken + " at " + confidenceText(c);
                refreshCount();
              });
            }).catch(function (err) { msg.className = "msg err"; msg.textContent = err.message; snap.disabled = false; });
          });
          cell.appendChild(snap);
        } else {
          status.textContent = "no nearby token";
        }
      }).catch(function (err) { status.className = "err"; status.textContent = err.message; });
    });

    var note = el("textarea");
    note.rows = 2;
    note.placeholder = "Pin a note for your coding agent...";
    body.appendChild(note);
    var pin = el("button", "btn", "Pin note");
    pin.addEventListener("click", function () {
      var text = note.value.trim();
      if (!text) return;
      pin.disabled = true;
      locate(node, null).then(function (cands) {
        if (!cands.length) throw new Error("Could not find this element's classes in your source, so there is nowhere to pin the note.");
        var c = cands[0];
        return api("POST", "/edits", { kind: "agent-note", elementName: info.name, elementId: info.id, file: c.file, line: c.line, note: text }).then(function () {
          msg.className = "msg ok";
          msg.textContent = "Pinned at " + confidenceText(c);
          note.value = "";
          refreshCount();
        });
      }).catch(function (err) { msg.className = "msg err"; msg.textContent = err.message; }).then(function () { pin.disabled = false; });
    });
    body.appendChild(pin);
    body.appendChild(msg);
  }

  paintTabs();
  refreshCount();
})();
`;
}
