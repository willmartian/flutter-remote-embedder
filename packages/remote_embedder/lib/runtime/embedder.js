// Remote embedder runtime: offscreen side.
// Must be loaded BEFORE the Flutter bootstrap. Installs the environment shims
// the engine needs in a hidden document, then serves frames to remote views
// and injects their input into the engine.
(() => {
  const config = self.REMOTE_EMBEDDER_CONFIG;
  const view = config.view;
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
  defineGetter(window, "devicePixelRatio", () => view.devicePixelRatio);

  const pendingFrames = new Map();
  let nextFrameId = 0;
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
    return callbacks.length;
  }

  // ---------------------------------------------------------------------------
  // Host element and capture.
  // ---------------------------------------------------------------------------
  // offscreen.html declares the host element so it exists before the engine
  // boots regardless of script timing; this only sizes it.
  let host = null;
  document.addEventListener(
    "DOMContentLoaded",
    () => {
      host = document.getElementById("remote-embedder-host");
      if (!host) {
        host = document.createElement("div");
        host.id = "remote-embedder-host";
        document.body.prepend(host);
      }
      Object.assign(host.style, {
        position: "absolute",
        left: "0",
        top: "0",
        width: `${view.width}px`,
        height: `${view.height}px`,
        overflow: "hidden",
        background: view.background,
      });
    },
    { once: true },
  );

  const out = new OffscreenCanvas(1, 1);
  const outCtx = out.getContext("2d");
  const snap = new OffscreenCanvas(1, 1);
  const snapCtx = snap.getContext("2d");

  const flutterView = () => host?.querySelector("flutter-view") ?? host?.firstElementChild ?? null;

  function findCanvases() {
    const root = flutterView();
    if (!root) return [];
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

  function capture() {
    const root = flutterView();
    const canvases = findCanvases();
    if (!root || canvases.length === 0) return null;
    const dpr = view.devicePixelRatio;
    const rootRect = root.getBoundingClientRect();
    const w = Math.max(1, Math.round(rootRect.width * dpr));
    const h = Math.max(1, Math.round(rootRect.height * dpr));
    if (out.width !== w || out.height !== h) {
      out.width = w;
      out.height = h;
    }
    outCtx.fillStyle = view.background;
    outCtx.fillRect(0, 0, w, h);
    for (const c of canvases) {
      if (c.width === 0 || c.height === 0) continue;
      const r = c.getBoundingClientRect();
      outCtx.drawImage(c, (r.left - rootRect.left) * dpr, (r.top - rootRect.top) * dpr, r.width * dpr, r.height * dpr);
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Snapshot. Offscreen documents only get chrome.runtime, so the service
  // worker writes it to chrome.storage.session (memory-only, never on disk).
  // ---------------------------------------------------------------------------
  let snapshotTimer = null;
  let snapshotsEnabled = snapshotConfig.enabled;

  async function takeSnapshot() {
    if (!snapshotsEnabled) return;
    const canvas = capture();
    if (!canvas) return;
    snap.width = canvas.width;
    snap.height = canvas.height;
    snapCtx.drawImage(canvas, 0, 0);
    const blob = await snap.convertToBlob({ type: "image/webp", quality: snapshotConfig.quality });
    const dataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(blob);
    });
    await chrome.runtime.sendMessage({ type: MSG.snapshot, snapshot: { dataUrl, bytes: blob.size, at: Date.now() } });
  }

  function scheduleSnapshot() {
    if (!snapshotsEnabled) return;
    clearTimeout(snapshotTimer);
    snapshotTimer = setTimeout(takeSnapshot, snapshotConfig.idleMs);
  }

  // ---------------------------------------------------------------------------
  // Protocol with remote views.
  // ---------------------------------------------------------------------------
  const channel = new BroadcastChannel(config.channel);
  let attached = false;
  let forceCapture = true;
  let lastEditing = null;
  let textRev = 0;
  let bitmapCloneSupported = true;
  const attachListeners = new Set();

  function setAttached(value) {
    if (attached === value) return;
    attached = value;
    for (const l of attachListeners) l(value);
  }

  function editingState() {
    const el = activeEditable();
    if (!el) return { active: false };
    return {
      active: true,
      value: el.value,
      start: el.selectionStart ?? el.value.length,
      end: el.selectionEnd ?? el.value.length,
      multiline: el.tagName === "TEXTAREA",
      inputType: el.type ?? "text",
      rev: textRev,
    };
  }

  function postFrame(seq) {
    const ran = tick();
    const editing = editingState();
    const editingChanged = JSON.stringify(editing) !== JSON.stringify(lastEditing);
    lastEditing = editing;
    if (ran > 0) scheduleSnapshot();

    const payload = { type: "frame", seq, ran, editing: editingChanged ? editing : undefined };
    if (ran > 0 || forceCapture) {
      const canvas = capture();
      if (canvas) {
        forceCapture = false;
        if (bitmapCloneSupported) {
          try {
            channel.postMessage({ ...payload, bitmap: canvas.transferToImageBitmap() });
            return;
          } catch (e) {
            console.warn("[remote-embedder] ImageBitmap clone unsupported, falling back to ImageData", e);
            bitmapCloneSupported = false;
          }
        }
        payload.imageData = outCtx.getImageData(0, 0, canvas.width, canvas.height);
      }
    }
    channel.postMessage(payload);
  }

  function inject(msg) {
    const root = flutterView();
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
    switch (msg.kind) {
      case "pointer":
        root.dispatchEvent(
          new PointerEvent(msg.name, {
            ...base,
            clientX: msg.x,
            clientY: msg.y,
            screenX: msg.x,
            screenY: msg.y,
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
            clientX: msg.x,
            clientY: msg.y,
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
        if (!el) return;
        textRev = msg.rev;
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
    switch (msg.type) {
      case "attach":
        setAttached(true);
        forceCapture = true;
        lastEditing = null;
        channel.postMessage({ type: "attached", hasView: !!flutterView() });
        break;
      case "detach":
        setAttached(false);
        break;
      case "pull":
        postFrame(msg.seq);
        break;
      case "input":
        inject(msg);
        break;
    }
  };

  // Keep the engine ticking while nothing is attached (boot, timers, animations).
  setInterval(() => {
    if (!attached && tick() > 0) scheduleSnapshot();
  }, 250);

  // ---------------------------------------------------------------------------
  // API for the Dart side (package:remote_embedder).
  // ---------------------------------------------------------------------------
  window.remoteEmbedder = {
    get attached() {
      return attached;
    },
    addAttachListener: (listener) => attachListeners.add(listener),
    clearSnapshot: () => {
      clearTimeout(snapshotTimer);
      return chrome.runtime.sendMessage({ type: MSG.clearSnapshot });
    },
    setSnapshotsEnabled: (enabled) => {
      snapshotsEnabled = !!enabled && snapshotConfig.enabled;
      if (!snapshotsEnabled) clearTimeout(snapshotTimer);
    },
    snapshotNow: () => {
      clearTimeout(snapshotTimer);
      return takeSnapshot();
    },
  };

  channel.postMessage({ type: "ready" });
})();
