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
  window.requestAnimationFrame = (cb) => {
    pendingFrames.set(++nextFrameId, cb);
    return nextFrameId;
  };
  window.cancelAnimationFrame = (id) => pendingFrames.delete(id);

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
    return callbacks.length;
  }

  // ---------------------------------------------------------------------------
  // Views. One host element per configured surface; the engine attaches a
  // <flutter-view> into each once it has booted.
  // ---------------------------------------------------------------------------
  const views = new Map();
  let app = null;

  for (const [name, size] of Object.entries(config.views)) {
    views.set(name, {
      name,
      width: size.width,
      height: size.height,
      host: null,
      viewId: null,
      attached: false,
      forceCapture: true,
      capturedSerial: -1,
      lastEditing: null,
      textRev: 0,
      snapshotTimer: null,
      out: new OffscreenCanvas(1, 1),
    });
  }

  document.addEventListener(
    "DOMContentLoaded",
    () => {
      let top = 0;
      for (const view of views.values()) {
        const host = document.createElement("div");
        host.id = `remote-embedder-host-${view.name}`;
        Object.assign(host.style, {
          position: "absolute",
          left: "0",
          top: `${top}px`,
          width: `${view.width}px`,
          height: `${view.height}px`,
          overflow: "hidden",
          background,
        });
        document.body.append(host);
        view.host = host;
        top += view.height;
      }
      if (app) addViews();
    },
    { once: true },
  );

  function addViews() {
    for (const view of views.values()) {
      if (view.viewId !== null || !view.host) continue;
      view.viewId = app.addView({ hostElement: view.host, initialData: { view: view.name } });
    }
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
    await chrome.runtime.sendMessage({ type: MSG.snapshot, view: view.name, snapshot: { dataUrl, bytes: blob.size, at: Date.now() } });
  }

  function scheduleSnapshots() {
    if (!snapshotsEnabled) return;
    for (const view of views.values()) {
      clearTimeout(view.snapshotTimer);
      view.snapshotTimer = setTimeout(() => takeSnapshot(view), snapshotConfig.idleMs);
    }
  }

  // ---------------------------------------------------------------------------
  // Protocol with remote views. Every message names its view.
  // ---------------------------------------------------------------------------
  const channel = new BroadcastChannel(config.channel);
  let bitmapCloneSupported = true;
  const attachListeners = new Set();

  const anyAttached = () => [...views.values()].some((v) => v.attached);

  function setAttached(view, value) {
    if (view.attached === value) return;
    view.attached = value;
    for (const l of attachListeners) l(view.name, value);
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

    const payload = { type: "frame", view: view.name, instance, seq, ran, editing: editingChanged ? editing : undefined };
    if (view.forceCapture || view.capturedSerial < frameSerial) {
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

  channel.onmessage = ({ data: msg }) => {
    const view = views.get(msg.view);
    if (!view) return;
    switch (msg.type) {
      case "attach":
        setAttached(view, true);
        view.forceCapture = true;
        view.lastEditing = null;
        channel.postMessage({ type: "attached", view: view.name, instance: msg.instance, hasView: !!flutterView(view) });
        break;
      case "detach":
        setAttached(view, false);
        break;
      case "pull":
        postFrame(view, msg.seq, msg.instance);
        break;
      case "input":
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
      return [...views.values()].filter((v) => v.attached).map((v) => v.name);
    },
    addAttachListener: (listener) => attachListeners.add(listener),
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
