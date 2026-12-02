// Remote embedder runtime: view side.
// Defines <remote-flutter-view>: a canvas showing whatever the engine rendered,
// a snapshot layer for the first paint, and input forwarding. Load config.js
// and this file in <head> so the element upgrades during parsing.
(() => {
  const config = self.REMOTE_EMBEDDER_CONFIG;
  const view = config.view;
  const MSG = config.messages;

  const STYLE = `
    :host { position: relative; display: block; overflow: hidden; background: ${view.background}; }
    canvas { position: relative; z-index: 1; display: block; cursor: default; }
    img { position: absolute; left: 0; top: 0; z-index: 0; }
    textarea { position: fixed; left: -1000px; top: 0; width: 1px; height: 1px; opacity: 0; }
    .stats {
      position: absolute; right: 4px; bottom: 4px; z-index: 2; font: 10px ui-monospace, monospace; color: #fff;
      background: rgba(0,0,0,.55); padding: 2px 5px; border-radius: 3px; pointer-events: none; white-space: nowrap;
    }
  `;

  class RemoteFlutterView extends HTMLElement {
    #channel = null;
    #canvas = null;
    #ctx = null;
    #kb = null;
    #stats = null;
    #attached = false;
    #seq = 0;
    #pullInFlight = null;
    #pullSentAt = 0;
    #frames = 0;
    #latencySum = 0;
    #editing = { active: false };
    #textRev = 0;
    #raf = 0;
    #openedAt = performance.now();

    /** Milliseconds from element creation to the first live frame, or null. */
    firstFrameMs = null;
    /** Details about the snapshot shown before the first live frame, if any. */
    snapshot = null;

    connectedCallback() {
      const width = Number(this.getAttribute("width")) || view.width;
      const height = Number(this.getAttribute("height")) || view.height;
      const dpr = view.devicePixelRatio;
      const root = this.attachShadow({ mode: "open" });
      root.innerHTML = `<style>${STYLE}</style>`;

      this.style.width = `${width}px`;
      this.style.height = `${height}px`;

      this.#canvas = document.createElement("canvas");
      this.#canvas.width = width * dpr;
      this.#canvas.height = height * dpr;
      this.#canvas.style.width = `${width}px`;
      this.#canvas.style.height = `${height}px`;
      root.append(this.#canvas);

      this.#kb = document.createElement("textarea");
      this.#kb.setAttribute("autocomplete", "off");
      this.#kb.setAttribute("autocapitalize", "off");
      this.#kb.setAttribute("spellcheck", "false");
      this.#kb.setAttribute("aria-hidden", "true");
      root.append(this.#kb);

      if (this.hasAttribute("debug")) {
        this.#stats = document.createElement("div");
        this.#stats.className = "stats";
        root.append(this.#stats);
      }

      this.#showSnapshot(root, width, height);
      this.#wireInput();

      this.#channel = new BroadcastChannel(config.channel);
      this.#channel.onmessage = ({ data }) => this.#onMessage(data);
      window.addEventListener("pagehide", () => this.#post({ type: "detach" }), { once: true });
      chrome.runtime.sendMessage({ type: MSG.ensureOffscreen }).then(
        () => this.#attach(),
        () => this.#attach(),
      );
      this.#attach();
      this.#loop();
    }

    disconnectedCallback() {
      cancelAnimationFrame(this.#raf);
      this.#post({ type: "detach" });
      this.#channel?.close();
    }

    async #showSnapshot(root, width, height) {
      if (!config.snapshot.enabled) return;
      const t0 = performance.now();
      const stored = (await chrome.storage.session.get(config.snapshot.key))[config.snapshot.key];
      this.snapshot = { found: !!stored, readMs: Math.round((performance.now() - t0) * 10) / 10 };
      if (!stored || this.firstFrameMs !== null) return;
      const img = new Image();
      img.src = stored.dataUrl;
      img.width = width;
      img.height = height;
      await img.decode();
      if (this.firstFrameMs !== null) return;
      root.append(img);
      Object.assign(this.snapshot, { bytes: stored.bytes, ageMs: Date.now() - stored.at, shownMs: Math.round(performance.now() - t0) });
      this.dispatchEvent(new CustomEvent("snapshot", { detail: this.snapshot }));
    }

    #post(msg) {
      this.#channel?.postMessage(msg);
    }

    #sendInput(msg) {
      if (this.#attached) this.#post({ type: "input", ...msg });
    }

    #attach() {
      this.#post({ type: "attach" });
    }

    #loop() {
      this.#pull();
      if (this.#stats && this.#frames > 0 && this.#frames % 30 === 0) {
        this.#stats.textContent = `first ${this.firstFrameMs}ms · ${this.#frames} frames · rtt ${(this.#latencySum / this.#seq).toFixed(1)}ms`;
      }
      this.#raf = requestAnimationFrame(() => this.#loop());
    }

    #pull() {
      if (!this.#attached) return;
      if (this.#pullInFlight !== null && performance.now() - this.#pullSentAt < 250) return;
      this.#pullInFlight = ++this.#seq;
      this.#pullSentAt = performance.now();
      this.#post({ type: "pull", seq: this.#pullInFlight });
    }

    #onMessage(msg) {
      switch (msg.type) {
        case "ready":
          this.#attach();
          break;
        case "attached":
          this.#attached = true;
          break;
        case "frame":
          if (msg.seq === this.#pullInFlight) {
            this.#latencySum += performance.now() - this.#pullSentAt;
            this.#pullInFlight = null;
          }
          this.#drawFrame(msg);
          this.#syncEditing(msg.editing);
          break;
      }
    }

    #drawFrame(msg) {
      if (msg.bitmap) {
        this.#ctx ??= this.#canvas.getContext("bitmaprenderer");
        this.#ctx.transferFromImageBitmap(msg.bitmap);
      } else if (msg.imageData) {
        this.#ctx ??= this.#canvas.getContext("2d");
        this.#ctx.putImageData(msg.imageData, 0, 0);
      } else {
        return;
      }
      this.#frames++;
      if (this.firstFrameMs === null) {
        this.firstFrameMs = Math.round(performance.now() - this.#openedAt);
        this.shadowRoot.querySelector("img")?.remove();
        this.dispatchEvent(new CustomEvent("firstframe", { detail: { ms: this.firstFrameMs } }));
      }
    }

    #syncEditing(next) {
      if (!next) return;
      const activated = next.active && !this.#editing.active;
      this.#editing = next;
      if (!next.active) {
        this.#kb.value = "";
        return;
      }
      // The engine echoes the last revision it applied. Anything older is a
      // stale echo of our own typing and must not overwrite the local buffer.
      if (!activated && next.rev !== this.#textRev) return;
      if (next.value !== this.#kb.value) {
        this.#kb.value = next.value;
        this.#kb.setSelectionRange(next.start, next.end);
      }
    }

    #wireInput() {
      const canvas = this.#canvas;
      const kb = this.#kb;
      const mods = (e) => ({ ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey });
      const local = (e) => {
        const r = canvas.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
      };

      for (const name of ["pointerdown", "pointerup", "pointermove", "pointercancel", "pointerenter", "pointerleave"]) {
        canvas.addEventListener(name, (e) => {
          if (name === "pointerdown") {
            canvas.setPointerCapture(e.pointerId);
            e.preventDefault();
          }
          this.#sendInput({ kind: "pointer", name, ...local(e), button: e.button, buttons: e.buttons, ...mods(e) });
          kb.focus({ preventScroll: true });
        });
      }
      canvas.addEventListener("contextmenu", (e) => e.preventDefault());
      canvas.addEventListener(
        "wheel",
        (e) => {
          e.preventDefault();
          this.#sendInput({ kind: "wheel", ...local(e), deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode, ...mods(e) });
        },
        { passive: false },
      );

      for (const name of ["keydown", "keyup"]) {
        window.addEventListener(name, (e) => {
          const editing = this.#editing;
          // Keep focus inside the view, and keep single-line fields single-line.
          if (e.key === "Tab" || (e.key === "Enter" && !editing.multiline) || (!editing.active && e.key.length > 1)) e.preventDefault();
          this.#sendInput({ kind: "key", name, key: e.key, code: e.code, keyCode: e.keyCode, location: e.location, repeat: e.repeat, ...mods(e) });
        });
      }
      kb.addEventListener("input", () => {
        if (!this.#editing.active) {
          kb.value = "";
          return;
        }
        this.#sendInput({ kind: "text", rev: ++this.#textRev, value: kb.value, start: kb.selectionStart, end: kb.selectionEnd });
      });
      kb.addEventListener("blur", () => setTimeout(() => kb.focus({ preventScroll: true }), 0));
      kb.focus({ preventScroll: true });
    }
  }

  customElements.define("remote-flutter-view", RemoteFlutterView);
})();
