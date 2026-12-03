## Unreleased

- Dynamic views: a view marked `dynamic` gets one engine view per element `key`, made on attach and removed
  `keep_alive_ms` after its last element leaves; `RemoteEmbedder.viewKey` on the Dart side.
- Resizing: an element's `width` and `height` may change, and its engine view follows.
- Host drags: `RemoteEmbedder.beginHostDrag` lets a view ask its host to move or resize it (`hostdrag` event, and a
  `remote-embedder:host-drag` message from injected frames).
- A surface stays attached while any element shows it, not just the last one to attach.
- Fix: views added after boot never got a frame, and resizes were lost; `ResizeObserver` is shimmed in the
  hidden document.
- Fix: frames CanvasKit presents after the tick that drew them were missed; views keep being captured briefly
  after any frame.

## 0.2.0

- Multi-view: `views:` map in the config, one engine view per surface, `<remote-flutter-view view="NAME">`,
  per-view snapshots, `RemoteViewApp` and `RemoteEmbedder.viewName` on the Dart side.
- Breaking: `view:` config key replaced by `views:`; `device_pixel_ratio` and `background` moved to the top level;
  apps must use `runWidget(RemoteViewApp(...))`.

## 0.1.0

- Initial release: Chrome offscreen host, `<remote-flutter-view>` element, session snapshots, `init` and `build` CLI.
