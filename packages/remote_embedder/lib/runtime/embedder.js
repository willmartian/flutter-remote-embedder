// Remote embedder runtime: offscreen side.
// Must be loaded BEFORE the Flutter bootstrap. Installs the environment shims
// the engine needs in a hidden document, hosts one engine view per configured
// surface, serves frames to remote views, and injects their input.
(() => {
  const config = self.REMOTE_EMBEDDER_CONFIG;
  const dpr = config.devicePixelRatio;
  const background = config.background;
  const snapshotConfig = config.snapshot;
  const MSG = config.messages;

  // ---------------------------------------------------------------------------
  // Shims. An offscreen document is hidden and never gets rendering
  // opportunities, so the engine would pause itself and never get a frame.
  // ---------------------------------------------------------------------------
  const defineGetter = (obj, prop, get) => Object.defineProperty(obj, prop, { get, configurable: true });
  defineGetter(document, "visibilityState", () => "visible");
  defineGetter(document, "hidden", () => false);
  document.hasFocus = () => true;
  defineGetter(window, "devicePixelRatio", () => dpr);

  const pendingFrames = new Map();
  let nextFrameId = 0;
  let frameSerial = 0;
  // When frames last ran. The engine presents some frames asynchronously, so
  // pixels can land after the tick that drew them; views keep being captured
  // for a short while after any frame so those are not missed.
  let lastFrameAt = -Infinity;
  const SETTLE_MS = 150;
  window.requestAnimationFrame = (cb) => {
    pendingFrames.set(++nextFrameId, cb);
    return nextFrameId;
  };
  window.cancelAnimationFrame = (id) => pendingFrames.delete(id);

  // ResizeObserver reports at rendering steps too, so here it would never
  // report at all. The engine learns that a view exists, and how big it is,
  // only from an observer on the view's host element: views added at boot are
  // read when the framework starts, but a view added later would never get a
  // frame, and a resized one would keep its old size. This one reports on
  // observe(), as the real one would at the next rendering step, and again
  // whenever the runtime resizes a host (notifyResized).
  const observersOf = new Map(); // element -> Set<observer>
  class HiddenDocumentResizeObserver {
    #callback;
    #targets = new Set();
    constructor(callback) {
      this.#callback = callback;
    }
    observe(target) {
      this.#targets.add(target);
      if (!observersOf.has(target)) observersOf.set(target, new Set());
      observersOf.get(target).add(this);
      setTimeout(() => this.#report(target), 0);
    }
    unobserve(target) {
      this.#targets.delete(target);
      observersOf.get(target)?.delete(this);
    }
    disconnect() {
      for (const target of this.#targets) observersOf.get(target)?.delete(this);
      this.#targets.clear();
    }
    #report(target) {
      if (!this.#targets.has(target)) return;
      this.#callback([{ target, contentRect: target.getBoundingClientRect() }], this);
    }
    static notify(target) {
      for (const observer of observersOf.get(target) ?? []) observer.#report(target);
    }
  }
  window.ResizeObserver = HiddenDocumentResizeObserver;
  const notifyResized = (element) => HiddenDocumentResizeObserver.notify(element);

  // Runs queued engine frame callbacks. Returns how many ran.
  function tick() {
    if (pendingFrames.size === 0) return 0;
    const callbacks = [...pendingFrames.values()];
    pendingFrames.clear();
    const now = performance.now();
    for (const cb of callbacks) {
      try {
        cb(now);
      } catch (e) {
        console.error("[remote-embedder] frame callback failed", e);
      }
    }
    frameSerial += callbacks.length;
    lastFrameAt = performance.now();
    return callbacks.length;
  }

  // ---------------------------------------------------------------------------
  // Views. One host element per surface; the engine attaches a <flutter-view>
  // into each. A configured view is one surface, made at boot. A view marked
  // `dynamic` is a template instead: each distinct `key` an element asks for
  // gets a surface of its own, made on first attach and removed a while after
  // the last element showing it goes away.
  // ---------------------------------------------------------------------------
  const views = new Map(); // surface id -> surface
  let app = null;
  let documentReady = false;
  let nextTop = 0;

  const surfaceId = (name, key) => (key == null ? name : `${name}:${key}`);

  function createSurface(name, key, width, height) {
    const view = {
      id: surfaceId(name, key),
      name,
      key: key ?? null,
      width,
      height,
      host: null,
      viewId: null,
      instances: new Set(),
      lastInputInstance: null,
      removeTimer: null,
      forceCapture: true,
      capturedSerial: -1,
      lastEditing: null,
      textRev: 0,
      snapshotTimer: null,
      out: new OffscreenCanvas(1, 1),
    };
    views.set(view.id, view);
    if (documentReady) mountSurface(view);
    return view;
  }

  // Hosts are stacked so none overlaps another; input is dispatched on each
  // view's own element, so where a host sits only matters for coordinates.
  function mountSurface(view) {
    const host = document.createElement("div");
    host.id = `remote-embedder-host-${view.id}`;
    Object.assign(host.style, {
      position: "absolute",
      left: "0",
      top: `${nextTop}px`,
      width: `${view.width}px`,
      height: `${view.height}px`,
      overflow: "hidden",
      background,
    });
    nextTop += view.height;
    document.body.append(host);
    view.host = host;
    if (app) addView(view);
  }

  function addView(view) {
    if (view.viewId !== null || !view.host) return;
    view.viewId = app.addView({ hostElement: view.host, initialData: { view: view.name, key: view.key } });
  }

  function removeSurface(view) {
    clearTimeout(view.removeTimer);
    clearTimeout(view.snapshotTimer);
    if (app && view.viewId !== null) app.removeView(view.viewId);
    view.host?.remove();
    views.delete(view.id);
  }

  // The surface a message is about, made on demand for a dynamic view.
  function surfaceFor(msg, create) {
    const id = surfaceId(msg.view, msg.key);
    const existing = views.get(id);
    if (existing || !create) return existing ?? null;
    const template = config.views[msg.view];
    if (!template?.dynamic || msg.key == null) return null;
    return createSurface(msg.view, msg.key, msg.width || template.width, msg.height || template.height);
  }

  for (const [name, size] of Object.entries(config.views)) {
    if (!size.dynamic) createSurface(name, null, size.width, size.height);
  }

  document.addEventListener(
    "DOMContentLoaded",
    () => {
      documentReady = true;
      for (const view of views.values()) mountSurface(view);
    },
    { once: true },
  );

  function addViews() {
    for (const view of views.values()) addView(view);
  }

  const flutterView = (view) => view.host?.querySelector("flutter-view") ?? null;

  function findCanvases(root) {
    const roots = [root];
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) roots.push(el.shadowRoot);
    return roots.flatMap((r) => [...r.querySelectorAll("canvas")]);
  }

  // document.activeElement stops at the shadow host; descend into it.
  function activeEditable() {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA") ? el : null;
  }

  function viewOwning(el) {
    for (const view of views.values()) if (view.host?.contains(el)) return view;
    return null;
  }

  function capture(view) {
    const root = flutterView(view);
    if (!root) return null;
    const canvases = findCanvases(root);
    if (canvases.length === 0) return null;
    const rootRect = root.getBoundingClientRect();
    const w = Math.max(1, Math.round(rootRect.width * dpr));
    const h = Math.max(1, Math.round(rootRect.height * dpr));
    const out = view.out;
    if (out.width !== w || out.height !== h) {
      out.width = w;
      out.height = h;
    }
    const ctx = out.getContext("2d");
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, w, h);
    for (const c of canvases) {
      if (c.width === 0 || c.height === 0) continue;
      const r = c.getBoundingClientRect();
      ctx.drawImage(c, (r.left - rootRect.left) * dpr, (r.top - rootRect.top) * dpr, r.width * dpr, r.height * dpr);
    }
    view.capturedSerial = frameSerial;
    return out;
  }

  // ---------------------------------------------------------------------------
  // Snapshots. Offscreen documents only get chrome.runtime, so the service
  // worker writes them to chrome.storage.session (memory-only, never on disk).
  // ---------------------------------------------------------------------------
  let snapshotsEnabled = snapshotConfig.enabled;

  async function takeSnapshot(view) {
    if (!snapshotsEnabled) return;
    const canvas = capture(view);
    if (!canvas) return;
    const copy = new OffscreenCanvas(canvas.width, canvas.height);
    copy.getContext("2d").drawImage(canvas, 0, 0);
    const blob = await copy.convertToBlob({ type: "image/webp", quality: snapshotConfig.quality });
    const dataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(blob);
    });
    await chrome.runtime.sendMessage({ type: MSG.snapshot, view: view.id, snapshot: { dataUrl, bytes: blob.size, at: Date.now() } });
  }

  function scheduleSnapshots() {
    if (!snapshotsEnabled) return;
    for (const view of views.values()) {
      clearTimeout(view.snapshotTimer);
      view.snapshotTimer = setTimeout(() => takeSnapshot(view), snapshotConfig.idleMs);
    }
  }

  // ---------------------------------------------------------------------------
  // Protocol with remote views. Every message names its view, and its key for
  // a dynamic view; the pair picks the surface.
  // ---------------------------------------------------------------------------
  const channel = new BroadcastChannel(config.channel);
  let bitmapCloneSupported = true;
  const attachListeners = new Set();

  // A surface is attached while any element shows it: one tab detaching does
  // not take it away from another.
  const isAttached = (view) => view.instances.size > 0;
  const anyAttached = () => [...views.values()].some(isAttached);

  function attach(view, instance) {
    clearTimeout(view.removeTimer);
    const was = isAttached(view);
    view.instances.add(instance);
    if (!was) for (const l of attachListeners) l(view.name, true, view.key);
  }

  function detach(view, instance) {
    if (!view.instances.delete(instance) || isAttached(view)) return;
    for (const l of attachListeners) l(view.name, false, view.key);
    const template = config.views[view.name];
    if (template?.dynamic) view.removeTimer = setTimeout(() => removeSurface(view), template.keepAliveMs);
  }

  function editingState(view) {
    const el = activeEditable();
    if (!el || viewOwning(el) !== view) return { active: false };
    return {
      active: true,
      value: el.value,
      start: el.selectionStart ?? el.value.length,
      end: el.selectionEnd ?? el.value.length,
      multiline: el.tagName === "TEXTAREA",
      inputType: el.type ?? "text",
      rev: view.textRev,
    };
  }

  function postFrame(view, seq, instance) {
    const ran = tick();
    if (ran > 0) scheduleSnapshots();
    const editing = editingState(view);
    const editingChanged = JSON.stringify(editing) !== JSON.stringify(view.lastEditing);
    view.lastEditing = editing;

    const payload = { type: "frame", view: view.name, key: view.key, instance, seq, ran, editing: editingChanged ? editing : undefined };
    const settling = performance.now() - lastFrameAt < SETTLE_MS;
    if (view.forceCapture || settling || view.capturedSerial < frameSerial) {
      const canvas = capture(view);
      if (canvas) {
        view.forceCapture = false;
        if (bitmapCloneSupported) {
          try {
            channel.postMessage({ ...payload, bitmap: canvas.transferToImageBitmap() });
            return;
          } catch (e) {
            console.warn("[remote-embedder] ImageBitmap clone unsupported, falling back to ImageData", e);
            bitmapCloneSupported = false;
          }
        }
        payload.imageData = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      }
    }
    channel.postMessage(payload);
  }

  function inject(view, msg) {
    const root = flutterView(view);
    if (!root) return;
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      ctrlKey: !!msg.ctrlKey,
      shiftKey: !!msg.shiftKey,
      altKey: !!msg.altKey,
      metaKey: !!msg.metaKey,
    };
    // Host elements are stacked vertically; translate view-local coordinates.
    const hostRect = view.host.getBoundingClientRect();
    const x = hostRect.left + msg.x;
    const y = hostRect.top + msg.y;
    switch (msg.kind) {
      case "pointer":
        root.dispatchEvent(
          new PointerEvent(msg.name, {
            ...base,
            clientX: x,
            clientY: y,
            screenX: x,
            screenY: y,
            button: msg.button,
            buttons: msg.buttons,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
          }),
        );
        break;
      case "wheel":
        root.dispatchEvent(
          new WheelEvent("wheel", {
            ...base,
            clientX: x,
            clientY: y,
            deltaX: msg.deltaX,
            deltaY: msg.deltaY,
            deltaMode: msg.deltaMode,
          }),
        );
        break;
      case "key": {
        // The keyboard binding listens on window; text editing listens on the
        // focused input. Dispatch on the input so both see it via bubbling.
        const target = activeEditable() ?? root;
        target.dispatchEvent(
          new KeyboardEvent(msg.name, {
            ...base,
            key: msg.key,
            code: msg.code,
            keyCode: msg.keyCode,
            which: msg.keyCode,
            location: msg.location ?? 0,
            repeat: !!msg.repeat,
          }),
        );
        break;
      }
      case "text": {
        const el = activeEditable();
        if (!el || viewOwning(el) !== view) return;
        view.textRev = msg.rev;
        el.value = msg.value;
        try {
          el.setSelectionRange(msg.start, msg.end);
        } catch {
          // Not all input types support selection ranges.
        }
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: msg.value }));
        document.dispatchEvent(new Event("selectionchange"));
        break;
      }
    }
  }

  function resize(view, width, height) {
    if (!width || !height || (view.width === width && view.height === height)) return;
    view.width = width;
    view.height = height;
    if (view.host) {
      Object.assign(view.host.style, { width: `${width}px`, height: `${height}px` });
      notifyResized(view.host);
    }
    view.forceCapture = true;
  }

  channel.onmessage = ({ data: msg }) => {
    const view = surfaceFor(msg, msg.type === "attach");
    if (!view) return;
    switch (msg.type) {
      case "attach":
        attach(view, msg.instance);
        resize(view, msg.width, msg.height);
        view.forceCapture = true;
        view.lastEditing = null;
        channel.postMessage({ type: "attached", view: view.name, key: view.key, instance: msg.instance, hasView: !!flutterView(view) });
        break;
      case "detach":
        detach(view, msg.instance);
        break;
      case "resize":
        resize(view, msg.width, msg.height);
        break;
      case "pull":
        postFrame(view, msg.seq, msg.instance);
        break;
      case "input":
        view.lastInputInstance = msg.instance;
        inject(view, msg);
        break;
    }
  };

  // Keep the engine ticking while nothing is attached (boot, timers, animations).
  setInterval(() => {
    if (!anyAttached() && tick() > 0) scheduleSnapshots();
  }, 250);

  // ---------------------------------------------------------------------------
  // API for the bootstrap and for the Dart side (package:remote_embedder).
  // ---------------------------------------------------------------------------
  window.remoteEmbedder = {
    attachApp: (flutterApp) => {
      app = flutterApp;
      addViews();
    },
    get attached() {
      return anyAttached();
    },
    get attachedViews() {
      return [...new Set([...views.values()].filter(isAttached).map((v) => v.name))];
    },
    addAttachListener: (listener) => attachListeners.add(listener),
    // Hands the pointer that just went down in a view to the element showing
    // it, which lets go of it and tells its page where the drag began; the
    // page follows the pointer from there. `edge` is null to move the
    // surface, or one of n, ne, e, se, s, sw, w, nw to resize it from that edge.
    beginHostDrag: (viewId, edge) => {
      const view = [...views.values()].find((v) => v.viewId === viewId);
      if (!view?.lastInputInstance) return;
      channel.postMessage({ type: "hostdrag", view: view.name, key: view.key, instance: view.lastInputInstance, edge: edge ?? null });
    },
    clearSnapshot: () => {
      for (const view of views.values()) clearTimeout(view.snapshotTimer);
      return chrome.runtime.sendMessage({ type: MSG.clearSnapshot });
    },
    snapshotNow: () => {
      for (const view of views.values()) clearTimeout(view.snapshotTimer);
      return Promise.all([...views.values()].map(takeSnapshot));
    },
    setSnapshotsEnabled: (enabled) => {
      snapshotsEnabled = !!enabled && snapshotConfig.enabled;
      if (!snapshotsEnabled) for (const view of views.values()) clearTimeout(view.snapshotTimer);
    },
  };

  channel.postMessage({ type: "ready" });
})();
