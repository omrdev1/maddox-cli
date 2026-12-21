/**
 * The Lens overlay: a self-contained script (no dependencies, shadow DOM) that the local Lens server hands to your own dev
 * site. Pick an element, see its colour, size and spacing against your tokens, snap an off-token value to the nearest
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
    { css: "border-radius", label: "Radius", kind: "spacing" }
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
    '.panel,.launch,.btn,textarea{font:13px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;color:#141a21}' +
    '*{box-sizing:border-box}' +
    '.btn{pointer-events:auto;cursor:pointer;background:rgba(255,255,255,.62);border:1px solid rgba(58,72,90,.22);border-radius:7px;padding:6px 10px}' +
    '.btn:hover{border-color:#047857;background:rgba(255,255,255,.85)}' +
    '.btn:disabled{opacity:.55;cursor:default}' +
    '.launch{position:fixed;right:16px;bottom:16px;display:flex;gap:6px;align-items:center}' +
    '.launch .btn{background:rgba(244,247,250,.74);-webkit-backdrop-filter:blur(14px) saturate(1.15);backdrop-filter:blur(14px) saturate(1.15);box-shadow:0 1px 2px rgba(20,26,33,.1)}' +
    '.launch .on{border-color:#047857;color:#047857}' +
    '.box{position:fixed;border:2px solid #047857;background:rgba(4,120,87,.07);pointer-events:none;display:none}' +
    '.panel{pointer-events:auto;position:fixed;right:16px;bottom:60px;width:340px;max-height:70vh;overflow:auto;background:rgba(244,247,250,.72);-webkit-backdrop-filter:blur(18px) saturate(1.2);backdrop-filter:blur(18px) saturate(1.2);border:1px solid rgba(255,255,255,.75);border-radius:10px;padding:12px;display:none;box-shadow:0 0 0 1px rgba(58,72,90,.16),0 10px 32px rgba(20,26,33,.14)}' +
    '.panel h4{margin:0 0 8px;font-size:13px;font-weight:600;word-break:break-all}' +
    '.row{display:grid;grid-template-columns:96px 1fr;gap:4px 8px;padding:6px 0;border-top:1px solid rgba(58,72,90,.14)}' +
    '.row .v{font-family:ui-monospace,Menlo,monospace;word-break:break-all}' +
    '.ok{color:#047857}.warn{color:#9a5b06}.dim{color:#5d6773}.err{color:#b42318}' +
    'textarea{width:100%;background:rgba(255,255,255,.6);border:1px solid rgba(58,72,90,.22);border-radius:7px;padding:6px;font:inherit;margin-top:8px}' +
    '.msg{margin-top:8px}' +
    '</style>' +
    '<div class="box"></div>' +
    '<div class="panel"></div>' +
    '<div class="launch"><button class="btn toggle">Lens</button></div>';
  document.documentElement.appendChild(host);

  var box = root.querySelector(".box");
  var panel = root.querySelector(".panel");
  var toggle = root.querySelector(".toggle");
  var active = false;
  var selected = null;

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

  function refreshCount() {
    api("GET", "/edits").then(function (r) {
      toggle.textContent = "Lens" + (r.total ? " \\u00b7 " + r.total + " queued" : "");
    }).catch(function () { toggle.textContent = "Lens (server offline)"; });
  }

  function setActive(on) {
    active = on;
    toggle.classList.toggle("on", on);
    if (!on) { box.style.display = "none"; panel.style.display = "none"; selected = null; }
  }
  toggle.addEventListener("click", function () { setActive(!active); });

  function inHost(e) { return e.composedPath().indexOf(host) !== -1; }

  document.addEventListener("mousemove", function (e) {
    if (!active || inHost(e)) return;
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
    var info = describe(node);
    panel.style.display = "block";
    panel.textContent = "";
    panel.appendChild(el("h4", "", info.name));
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
      panel.appendChild(row);

      api("POST", "/lookup", { value: value, kind: prop.kind, role: prop.role }).then(function (r) {
        if (r.matched) {
          status.className = "ok";
          status.textContent = "on-token: " + r.nearestToken;
        } else if (r.nearestToken) {
          status.className = "warn";
          status.textContent = "off-token. nearest: " + r.nearestToken + " (" + r.nearestValue + ") ";
          var snap = el("button", "btn", "Snap to " + r.nearestToken);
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
    panel.appendChild(note);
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
    panel.appendChild(pin);
    panel.appendChild(msg);
  }

  refreshCount();
})();
`;
}
