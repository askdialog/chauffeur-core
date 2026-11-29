// Appended by the daemon to an HTML document the deliverable reader frames (`?fit=1`), never to
// the file. The frame has the reader's own size, and the page lies in one of two states:
//
// - Flow, as a browser or Claude shows it: laid out at the frame's width, scrolled natively, its
//   text selectable; a resize lays it out again. A page that fits its frame's width stays so.
// - Canvas, for a page wider than its frame (a diagram of fixed size) or once zoomed: it no
//   longer scrolls, it is moved and scaled with a transform, which leaves its layout as the frame
//   made it, and is held against the frame's edges so that no blank band shows beyond it. A drag
//   (outside links and fields), the wheel or two fingers, the arrows and Page keys move it.
//
// A pinch, Ctrl or ⌘ with the wheel, ⌘+ ⌘- ⌘0 zoom around the pointer; zoomed back to the fit, a
// page that fits its frame's width flows again. The app says how to fit a canvas ("page" or
// "width") and sends the zoom buttons as commands; the page owns its zoom and only reports it,
// for an app sending it back while a pinch runs made it oscillate.
(function () {
  var root = document.documentElement;
  var MIN = 0.1;
  var MAX = 5;
  var STEP = 1.25;
  var mode = "width";
  var zoom = 1; // on top of the fit
  var scale = 1;
  var x = 0;
  var y = 0;
  var size = null;
  var canvas = false;
  var frame = 0;

  function measure() {
    var transform = root.style.transform;
    root.style.transform = "";
    var body = document.body;
    size = {
      width: Math.max(1, root.scrollWidth, body ? body.scrollWidth : 0),
      height: Math.max(1, root.scrollHeight, body ? body.scrollHeight : 0),
    };
    root.style.transform = transform;
  }
  function wide() {
    return size.width > window.innerWidth + 1;
  }
  function fitted() {
    var across = Math.min(1, window.innerWidth / size.width);
    var down = Math.min(1, window.innerHeight / size.height);
    // Only a page wider than its frame fits whole; one more than twice too long would turn
    // unreadable: it fits the width and moves down.
    return mode === "page" && across < 1 && down >= across / 2 ? Math.min(across, down) : across;
  }
  function flowing() {
    return !wide() && Math.abs(zoom - 1) < 0.01;
  }

  // A canvas stays at the frame's origin: the wheel and keys that would scroll it move it instead,
  // its scrollbars are hidden and a scroll from elsewhere (a focus, an anchor) is undone. Nothing
  // may clip it: an `overflow` on the transformed root or on the body would cut the page at the
  // frame's width before it is scaled, a blank band beyond.
  function scrolling(on) {
    if (on) {
      root.style.removeProperty("scrollbar-width");
      if (document.body) document.body.style.removeProperty("overflow");
    } else {
      root.style.setProperty("scrollbar-width", "none");
      if (document.body) document.body.style.setProperty("overflow", "visible", "important");
    }
  }
  window.addEventListener("scroll", function () {
    if (canvas && (window.scrollX || window.scrollY)) window.scrollTo(0, 0);
  });
  // From flow to canvas, the part of the page in view stays where it was, and back.
  function toCanvas() {
    if (canvas) return;
    canvas = true;
    x = -window.scrollX;
    y = -window.scrollY;
    scale = 1;
    scrolling(false);
    window.scrollTo(0, 0);
  }
  function toFlow() {
    if (!canvas) return;
    canvas = false;
    var top = -y / scale;
    root.style.transform = "";
    root.style.transformOrigin = "";
    root.style.cursor = "";
    scrolling(true);
    zoom = 1;
    scale = 1;
    window.scrollTo(0, top);
  }

  // Narrower than the frame, the page is centred (and, fitting a page, centred down too);
  // wider, it is held so that its edges never come inside the frame.
  function hold(position, length, room, centre) {
    if (length <= room) return centre ? (room - length) / 2 : 0;
    return Math.min(0, Math.max(room - length, position));
  }
  function place() {
    if (!size) measure();
    if (flowing()) {
      toFlow();
      report();
      return;
    }
    toCanvas();
    scale = Math.min(MAX, Math.max(MIN, fitted() * zoom));
    x = hold(x, size.width * scale, window.innerWidth, true);
    y = hold(y, size.height * scale, window.innerHeight, mode === "page");
    if (!frame) frame = window.requestAnimationFrame(draw);
  }
  // Drawn and reported once per frame, however many wheel events came in between.
  function draw() {
    frame = 0;
    if (!canvas) return;
    root.style.transformOrigin = "0 0";
    root.style.transform = "translate(" + x + "px, " + y + "px) scale(" + scale + ")";
    if (!drag || !drag.moved) root.style.cursor = size.width * scale > window.innerWidth + 1 || size.height * scale > window.innerHeight + 1 ? "grab" : "";
    report();
  }
  function report() {
    window.parent.postMessage({ type: "chauffeur:zoomed", zoom: zoom, scale: scale }, "*");
  }
  // Scales to `next`, keeping what lies under `at` (the frame's centre by default) where it is.
  function zoomTo(next, at) {
    if (!size) measure();
    toCanvas();
    var point = at || { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    next = Math.min(MAX, Math.max(MIN, next));
    x = point.x - ((point.x - x) * next) / scale;
    y = point.y - ((point.y - y) * next) / scale;
    zoom = next / fitted();
    // A pinch rarely lands back exactly on the fit.
    if (Math.abs(zoom - 1) < 0.01) zoom = 1;
    place();
  }
  function fit() {
    zoom = 1;
    // A page that flows again keeps the place it was read at; a canvas shows whole.
    if (canvas && wide()) { x = 0; y = 0; }
    place();
  }
  function move(dx, dy) {
    if (!canvas) return;
    x -= dx;
    y -= dy;
    place();
  }
  function refit() {
    measure();
    place();
  }

  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || event.source !== window.parent) return;
    if (data.type === "chauffeur:fit") {
      mode = data.mode === "page" ? "page" : "width";
      if (typeof data.zoom === "number" && data.zoom > 0) zoom = data.zoom;
      refit();
    } else if (data.type === "chauffeur:zoom") {
      if (data.action === "in") zoomTo(scale * STEP);
      else if (data.action === "out") zoomTo(scale / STEP);
      // Actual size: one pixel of the document on one of the screen.
      else if (data.action === "actual") zoomTo(1);
      else if (data.action === "fit") fit();
    }
  });

  // A box of the document that scrolls by itself keeps the wheel while it can still go that way.
  function scrolls(element, dx, dy) {
    for (; element && element !== document.body && element !== root; element = element.parentElement) {
      var style = window.getComputedStyle(element);
      var down = /(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight;
      var across = /(auto|scroll)/.test(style.overflowX) && element.scrollWidth > element.clientWidth;
      if (down && ((dy > 0 && element.scrollTop + element.clientHeight < element.scrollHeight - 1) || (dy < 0 && element.scrollTop > 0))) return true;
      if (across && ((dx > 0 && element.scrollLeft + element.clientWidth < element.scrollWidth - 1) || (dx < 0 && element.scrollLeft > 0))) return true;
    }
    return false;
  }
  window.addEventListener("wheel", function (event) {
    var unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
    var dx = event.deltaX * unit;
    var dy = event.deltaY * unit;
    // A trackpad's pinch reaches Chrome as a wheel with Ctrl.
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      // A pinch sends small steps, a mouse's wheel large ones: a notch zooms by about a fifth.
      var step = Math.max(-50, Math.min(50, dy));
      zoomTo(scale * Math.exp(-step / 200), { x: event.clientX, y: event.clientY });
      return;
    }
    // Flowing, the page scrolls natively.
    if (!canvas || scrolls(event.target, dx, dy)) return;
    event.preventDefault();
    // A mouse's wheel with Shift goes across.
    if (event.shiftKey && !dx) { dx = dy; dy = 0; }
    move(dx, dy);
  }, { passive: false });
  // And WebKit's, the app's window, as gestures.
  var pinched = 1;
  window.addEventListener("gesturestart", function (event) { event.preventDefault(); pinched = 1; });
  window.addEventListener("gesturechange", function (event) {
    event.preventDefault();
    zoomTo(scale * (event.scale / pinched), { x: event.clientX, y: event.clientY });
    pinched = event.scale;
  });
  window.addEventListener("gestureend", function (event) { event.preventDefault(); });

  // On a canvas, a drag moves the page; links, buttons and fields keep the pointer. Flowing, a
  // drag selects text as anywhere else.
  var INTERACTIVE = "a[href], button, input, textarea, select, label, summary, [contenteditable], [role=button], [role=link], [draggable=true]";
  var drag = null;
  window.addEventListener("mousedown", function (event) {
    if (!canvas || (event.button !== 0 && event.button !== 1)) return;
    if (event.target && event.target.closest && event.target.closest(INTERACTIVE)) return;
    // No text selection nor image drag starts under a drag.
    event.preventDefault();
    drag = { x: event.clientX, y: event.clientY, moved: false };
  });
  window.addEventListener("mousemove", function (event) {
    if (!drag) return;
    var dx = event.clientX - drag.x;
    var dy = event.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    drag.moved = true;
    root.style.cursor = "grabbing";
    drag.x = event.clientX;
    drag.y = event.clientY;
    move(-dx, -dy);
  });
  window.addEventListener("mouseup", function () {
    if (!drag) return;
    // The click that ends a drag is not a click on what lies under it.
    if (drag.moved) window.addEventListener("click", function (event) { event.stopPropagation(); event.preventDefault(); }, { capture: true, once: true });
    drag = null;
    place();
  });

  window.addEventListener("keydown", function (event) {
    var target = event.target;
    if (target && target.closest && target.closest("input, textarea, select, [contenteditable]")) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.key === "=" || event.key === "+") zoomTo(scale * STEP);
      else if (event.key === "-") zoomTo(scale / STEP);
      else if (event.key === "0") fit();
      else return;
      event.preventDefault();
      return;
    }
    if (!canvas) return;
    var page = window.innerHeight * 0.9;
    var far = 1e9;
    var moves = {
      ArrowDown: [0, 40], ArrowUp: [0, -40], ArrowRight: [40, 0], ArrowLeft: [-40, 0],
      PageDown: [0, page], PageUp: [0, -page], " ": [0, event.shiftKey ? -page : page],
      Home: [0, -far], End: [0, far],
    }[event.key];
    if (!moves) return;
    event.preventDefault();
    move(moves[0], moves[1]);
  });

  // A resize lays the page out again: it may now fit its frame, or no longer.
  window.addEventListener("resize", refit);
  window.addEventListener("load", refit);
  if (window.ResizeObserver) {
    var observer = new ResizeObserver(refit);
    var watch = function () { if (document.body) observer.observe(document.body); };
    if (document.body) watch(); else document.addEventListener("DOMContentLoaded", watch);
  }
})();
