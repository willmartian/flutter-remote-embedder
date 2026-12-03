## 0.2.0

- Multi-view: `views:` map in the config, one engine view per surface, `<remote-flutter-view view="NAME">`,
  per-view snapshots, `RemoteViewApp` and `RemoteEmbedder.viewName` on the Dart side.
- Breaking: `view:` config key replaced by `views:`; `device_pixel_ratio` and `background` moved to the top level;
  apps must use `runWidget(RemoteViewApp(...))`.

## 0.1.0

- Initial release: Chrome offscreen host, `<remote-flutter-view>` element, session snapshots, `init` and `build` CLI.
