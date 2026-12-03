// Remote embedder runtime: view side.
// Defines <remote-flutter-view view="NAME">: a canvas showing whatever the
// engine rendered for that view, a snapshot layer for the first paint, and
// input forwarding. Load config.js and this file in <head> so the element
// upgrades during parsing.
(() => {
  const config = self.REMOTE_EMBEDDER_CONFIG;
  const MSG = config.messages;

  const STYLE = `
    :host { position: relative; display: block; overflow: hidden; background: ${config.background}; }
    canvas { position: relative; z-index: 1; display: block; cursor: default; }
    img { position: absolute; left: 0; top: 0; z-index: 0; }
    textarea { position: fixed; left: -1000px; top: 0; width: 1px; height: 1px; opacity: 0; }
    .stats {
      position: absolute; right: 4px; bottom: 4px; z-index: 2; font: 10px ui-monospace, monospace; color: #fff;
      background: rgba(0,0,0,.55); padding: 2px 5px; border-radius: 3px; pointer-events: none; white-space: nowrap;
    }
  `;

  // Inside an iframe (a surface injected into a web page) the element must not
  // take keyboard focus on its own: that would steal focus from the page's
  // field and the host page would treat it as a blur. It focuses on click only.
  const EMBEDDED = window.top !== window;

  class RemoteFlutterView extends HTMLElement {
    #name = null;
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
    #suspended = false;
    // Several elements may show the same view (one per tab). Frames are
    // addressed to the element that pulled them.
    #instance = crypto.randomUUID();
    #width = 0;
    #height = 0;
    #resumedAt = 0;

    /** Milliseconds from element creation to the first live frame, or null. */
    firstFrameMs = null;
    /** Milliseconds from the last resume() to its first live frame, or null. */
    resumeFrameMs = null;
    /** Details about the snapshot shown before the first live frame, if any. */
    snapshot = null;

    /** Name of the engine view this element shows. */
    get view() {
      return this.#name;
    }

    connectedCallback() {
      this.#name = this.getAttribute("view") ?? Object.keys(config.views)[0];
      const size = config.views[this.#name];
      if (!size) {
        console.error(`[remote-embedder] unknown view "${this.#name}"; configured: ${Object.keys(config.views).join(", ")}`);
        return;
      }
      const width = Number(this.getAttribute("width")) || size.width;
      const height = Number(this.getAttribute("height")) || size.height;
      this.#width = width;
      this.#height = height;
      const dpr = config.devicePixelRatio;
      const root = this.attachShadow({ mode: "open" });
      root.innerHTML = `<style>${STYLE}</style>`;

      this.style.width = `${width}px`;
      this.style.height = `${height}px`;

      // Start idle when the page was loaded as `...#suspended` (a pre-injected,
      // hidden surface). The host resumes it with a postMessage when shown.
      this.#suspended = location.hash.includes("suspended");

      this.#canvas = document.createElement("canvas");
      this.#canvas.width = this.#suspended ? 1 : width * dpr;
      this.#canvas.height = this.#suspended ? 1 : height * dpr;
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

      this.#wireInput();
      this.#wireLifecycle();

      this.#channel = new BroadcastChannel(config.channel);
      this.#channel.onmessage = ({ data }) => this.#onMessage(data);
      window.addEventListener("pagehide", () => this.#post({ type: "detach", view: this.#name }), { once: true });
      chrome.runtime.sendMessage({ type: MSG.ensureOffscreen }).then(
        () => this.#suspended || this.#attach(),
        () => this.#suspended || this.#attach(),
      );
      if (!this.#suspended) {
        this.#showSnapshot(root, width, height);
        this.#attach();
        this.#loop();
      }
    }

    /** Stop pulling frames and release the bitmap. The engine keeps running. */
    suspend() {
      if (this.#suspended) return;
      this.#suspended = true;
      cancelAnimationFrame(this.#raf);
      this.#post({ type: "detach", view: this.#name });
      this.#attached = false;
      this.#pullInFlight = null;
      // Shrinking the canvas drops its backing store.
      this.#canvas.width = 1;
      this.#canvas.height = 1;
      this.shadowRoot.querySelector("img")?.remove();
      this.dispatchEvent(new CustomEvent("suspend"));
    }

    /** Resume after suspend(): re-attach and pull frames again. */
    resume() {
      if (!this.#suspended) return;
      this.#suspended = false;
      this.#resumedAt = performance.now();
      this.resumeFrameMs = null;
      const dpr = config.devicePixelRatio;
      this.#canvas.width = this.#width * dpr;
      this.#canvas.height = this.#height * dpr;
      if (this.#frames === 0) this.#showSnapshot(this.shadowRoot, this.#width, this.#height);
      this.#attach();
      this.#loop();
      this.dispatchEvent(new CustomEvent("resume"));
    }

    #wireLifecycle() {
      // A host page (content script) controls an injected surface with
      // postMessage, since it cannot reach into the extension-origin frame.
      window.addEventListener("message", (e) => {
        if (e.source !== window.parent || typeof e.data?.type !== "string") return;
        if (e.data.type === MSG.suspendView) this.suspend();
        if (e.data.type === MSG.resumeView) this.resume();
      });
      // No point pulling frames for a tab the user cannot see.
      let hiddenByVisibility = false;
      document.addEventListener("visibilitychange", () => {
        if (document.hidden && !this.#suspended) {
          hiddenByVisibility = true;
          this.suspend();
        } else if (!document.hidden && hiddenByVisibility) {
          hiddenByVisibility = false;
          this.resume();
        }
      });
    }

    disconnectedCallback() {
      cancelAnimationFrame(this.#raf);
      this.#post({ type: "detach", view: this.#name });
      this.#channel?.close();
    }

    async #showSnapshot(root, width, height) {
      if (!config.snapshot.enabled) return;
      const t0 = performance.now();
      const key = `${config.snapshot.keyPrefix}${this.#name}`;
      const stored = (await chrome.storage.session.get(key))[key];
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
      if (this.#attached) this.#post({ type: "input", view: this.#name, ...msg });
    }

    #attach() {
      this.#post({ type: "attach", view: this.#name, instance: this.#instance });
    }

    #loop() {
      if (this.#suspended) return;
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
      this.#post({ type: "pull", view: this.#name, instance: this.#instance, seq: this.#pullInFlight });
    }

    #onMessage(msg) {
      if (this.#suspended) return;
      if (msg.type !== "ready" && msg.view !== this.#name) return;
      if (msg.instance && msg.instance !== this.#instance) return;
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
      if (this.resumeFrameMs === null && this.#resumedAt) this.resumeFrameMs = Math.round(performance.now() - this.#resumedAt);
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
      if (!EMBEDDED) {
        kb.addEventListener("blur", () => setTimeout(() => kb.focus({ preventScroll: true }), 0));
        kb.focus({ preventScroll: true });
      }
    }
  }

  customElements.define("remote-flutter-view", RemoteFlutterView);
})();
