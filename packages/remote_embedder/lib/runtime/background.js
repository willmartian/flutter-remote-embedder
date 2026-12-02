// Remote embedder runtime: service worker side.
// Keeps the offscreen document (and the engine inside it) alive and stores
// snapshots in chrome.storage.session. importScripts this after config.js.
(() => {
  const config = self.REMOTE_EMBEDDER_CONFIG;
  const MSG = config.messages;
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

  chrome.runtime.onInstalled.addListener(() => ensureOffscreen());
  chrome.runtime.onStartup.addListener(() => ensureOffscreen());
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case MSG.ensureOffscreen:
        ensureOffscreen().then(() => sendResponse({ ok: true }), (e) => sendResponse({ error: String(e) }));
        return true;
      case MSG.snapshot:
        chrome.storage.session.set({ [config.snapshot.key]: msg.snapshot }).then(() => sendResponse({ ok: true }));
        return true;
      case MSG.clearSnapshot:
        chrome.storage.session.remove(config.snapshot.key).then(() => sendResponse({ ok: true }));
        return true;
    }
  });

  ensureOffscreen();
})();
