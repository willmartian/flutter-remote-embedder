// Remote embedder runtime: service worker side.
// Keeps the offscreen document (and the engine inside it) alive and stores
// per-view snapshots in chrome.storage.session. importScripts this after config.js.
(() => {
  const config = self.REMOTE_EMBEDDER_CONFIG;
  const MSG = config.messages;
  const snapshotKey = (view) => `${config.snapshot.keyPrefix}${view}`;
  let creating = null;

  async function ensureOffscreen() {
    if (await chrome.offscreen.hasDocument()) return;
    creating ??= chrome.offscreen
      .createDocument({
        url: config.offscreen.url,
        reasons: ["WORKERS"],
        justification: config.offscreen.justification,
      })
      .catch((e) => {
        if (!String(e).includes("single offscreen")) throw e;
      })
      .finally(() => (creating = null));
    await creating;
  }

  async function clearSnapshots() {
    const all = await chrome.storage.session.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith(config.snapshot.keyPrefix));
    if (keys.length) await chrome.storage.session.remove(keys);
  }

  chrome.runtime.onInstalled.addListener(() => ensureOffscreen());
  chrome.runtime.onStartup.addListener(() => ensureOffscreen());
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case MSG.ensureOffscreen:
        ensureOffscreen().then(() => sendResponse({ ok: true }), (e) => sendResponse({ error: String(e) }));
        return true;
      case MSG.snapshot:
        chrome.storage.session.set({ [snapshotKey(msg.view)]: msg.snapshot }).then(() => sendResponse({ ok: true }));
        return true;
      case MSG.clearSnapshot:
        clearSnapshots().then(() => sendResponse({ ok: true }));
        return true;
    }
  });

  ensureOffscreen();
})();
