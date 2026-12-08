// The passages of an HTML document, inside its sandbox (docs/adr/comments-on-shared-html.md):
// the reader's selection, the commented passages painted with CSS highlights, a click on one.
// One function, called as `(source)(channel, maxQuote)` ahead of the document's own scripts:
// by the daemon for the app's document reader (`?passages=<channel>`, crates/chauffeurd/src/
// canvas.rs) and by the share page (app/src/components/HtmlPassages.tsx). It hands the parent a
// MessagePort, announced with `channel`; the parent keeps the first port announced, which is
// this script's, as it runs before anything of the document's.
function annotateDocument(channel, maxQuote) {
  if (document.currentScript) document.currentScript.remove();
  var pair = new MessageChannel();
  var port = pair.port1;
  var send = function (message) { port.postMessage(message); };
  window.parent.postMessage({ type: "html-passages", channel: channel }, "*", [pair.port2]);
  var state = { anchors: [], active: null, focus: 0, clear: 0 };
  var ranges = new Map();
  var ALL = "chauffeur-passages";
  var CURRENT = "chauffeur-active-passage";

  function rebuild() {
    if (!document.body) return;
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        return node.parentElement && node.parentElement.closest("script, style, noscript, textarea, [hidden]")
          ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    var nodes = [];
    var text = "";
    for (var next = state.anchors.length ? walker.nextNode() : null; next; next = walker.nextNode()) {
      var compact = next.data.replace(/\s/g, "");
      if (!compact) continue;
      nodes.push({ node: next, start: text.length, end: text.length + compact.length });
      text += compact;
    }
    function point(index) {
      var entry = nodes.find(function (item) { return item.end > index; });
      if (!entry) return null;
      var remaining = index - entry.start;
      for (var offset = 0; offset < entry.node.length; offset += 1) {
        if (!/\s/.test(entry.node.data.charAt(offset)) && remaining-- === 0) return { node: entry.node, offset: offset };
      }
      return null;
    }
    ranges = new Map();
    var missing = [];
    var open = [];
    state.anchors.forEach(function (anchor) {
      var quote = anchor.quote.replace(/\s/g, "");
      var index = quote ? text.indexOf(quote) : -1;
      var start = index < 0 ? null : point(index);
      var end = index < 0 ? null : point(index + quote.length - 1);
      if (!start || !end) { missing.push(anchor.id); return; }
      var range = document.createRange();
      range.setStart(start.node, start.offset);
      range.setEnd(end.node, end.offset + 1);
      ranges.set(anchor.id, range);
      if (!anchor.resolved) open.push(range);
    });
    if (typeof Highlight !== "undefined" && CSS.highlights) {
      var active = state.active ? ranges.get(state.active) : undefined;
      CSS.highlights.set(ALL, new Highlight(...open));
      if (active) CSS.highlights.set(CURRENT, new Highlight(active));
      else CSS.highlights.delete(CURRENT);
    }
    send({ type: "missing", ids: missing });
  }

  port.addEventListener("message", function (event) {
    var previous = state;
    state = event.data;
    if (state.clear !== previous.clear) { var selection = window.getSelection(); if (selection) selection.removeAllRanges(); }
    rebuild();
    if (state.focus !== previous.focus && state.active) {
      var range = ranges.get(state.active);
      var element = range && range.startContainer.parentElement;
      if (element) element.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  });
  port.start();
  function ready() {
    var style = document.createElement("style");
    style.textContent = "::highlight(chauffeur-passages){background-color:#f0c75a66}::highlight(chauffeur-active-passage){background-color:#f0b838aa}";
    document.head.append(style);
    rebuild();
    var pending = false;
    new MutationObserver(function () {
      if (pending || !state.anchors.length) return;
      pending = true;
      requestAnimationFrame(function () { pending = false; rebuild(); });
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready);
  else ready();

  var pendingSelection = false;
  function reportSelection() {
    if (pendingSelection) return;
    pendingSelection = true;
    requestAnimationFrame(function () {
      pendingSelection = false;
      var selection = window.getSelection();
      var quote = selection ? selection.toString().trim() : "";
      if (!selection || !quote || quote.length > maxQuote || !selection.rangeCount) {
        send({ type: "selection" });
        return;
      }
      var box = selection.getRangeAt(0).getBoundingClientRect();
      if (box.width && box.height && box.bottom > 0 && box.top < window.innerHeight) {
        send({ type: "selection", quote: quote, top: box.bottom, left: box.right });
      } else send({ type: "selection" });
    });
  }
  document.addEventListener("selectionchange", reportSelection);
  window.addEventListener("scroll", reportSelection, true);
  window.addEventListener("resize", reportSelection);
  document.addEventListener("click", function (event) {
    var selection = window.getSelection();
    if (!event.isTrusted || (selection && !selection.isCollapsed)) return;
    var caret = document.caretRangeFromPoint ? document.caretRangeFromPoint(event.clientX, event.clientY) : null;
    if (!caret) return;
    for (var i = 0; i < state.anchors.length; i += 1) {
      var anchor = state.anchors[i];
      var range = ranges.get(anchor.id);
      if ((!anchor.resolved || anchor.id === state.active) && range && range.isPointInRange(caret.startContainer, caret.startOffset)) {
        send({ type: "thread", id: anchor.id });
        return;
      }
    }
  });
}
