# remote_embedder

Build Chrome extensions whose UI is a Flutter app running in a persistent
offscreen document, projected into extension pages through a
`<remote-flutter-view>` element.

## Setup

```sh
flutter pub add remote_embedder   # or a path/git dependency
dart run remote_embedder init
```

`init` creates, and never overwrites:

| File | Purpose |
|---|---|
| `remote_embedder.yaml` | view size, device pixel ratio, snapshot policy |
| `web/flutter_bootstrap.js` | boots the engine into the runtime's host element |
| `extension/manifest.json` | permissions `offscreen` + `storage`, CSP with `wasm-unsafe-eval` |
| `extension/background.js` | `importScripts` of the runtime glue |
| `extension/popup.html` | a page containing `<remote-flutter-view>` |

`extension/` is yours. Add pages, scripts, icons, locales as usual. Any page
that loads `remote_embedder/config.js` and `remote_embedder/remote-view.js`
can host a `<remote-flutter-view>`.

## Build

```sh
dart run remote_embedder build            # flutter build web + assemble
dart run remote_embedder build --no-flutter-build   # reassemble only
```

Output goes to `build/extension/` (configurable), laid out as:

```
build/extension/
  manifest.json, popup.html, background.js, ...   # copied from extension/
  flutter/            # flutter build web output + offscreen.html
  remote_embedder/    # runtime: config.js, embedder.js, background.js, remote-view.js
```

## Dart API

```dart
import 'package:remote_embedder/remote_embedder.dart';

RemoteEmbedder.isActive;          // running inside the embedder's offscreen document
RemoteEmbedder.isAttached;        // a remote view is currently open
RemoteEmbedder.onAttachChanged;   // Stream<bool>
RemoteEmbedder.clearSnapshot();   // call on lock / logout
RemoteEmbedder.snapshotNow();     // don't wait for the idle debounce
RemoteEmbedder.setSnapshotsEnabled(false);  // pause while showing something that must never be stored
```

All calls are no-ops outside the embedder, so `flutter run` keeps working.

## `<remote-flutter-view>`

Attributes: `width`, `height` (default from config), `debug` (stats overlay).
Properties: `firstFrameMs`, `snapshot`. Events: `firstframe`, `snapshot`.

## Snapshots

After the UI has been idle for `snapshot.idle_ms`, the runtime encodes the
last frame as WebP and stores it in `chrome.storage.session`. That storage is
memory-only and cleared when the browser exits; it never touches disk. The
element paints the snapshot in its first frame and removes it when the first
live frame lands.

Snapshots follow the UI: after `clearSnapshot()`, the next idle snapshot is of
whatever the app shows then. So on lock, navigate to the lock screen and call
`clearSnapshot()`; the stored picture becomes the lock screen. For screens
that must never be stored at all, call `setSnapshotsEnabled(false)` while
they are visible.

## How it works, and what can break

The runtime shims `document.visibilityState`, `document.hasFocus()`,
`devicePixelRatio`, and `requestAnimationFrame` before the engine loads, since
hidden documents never get rendering opportunities. Frames are captured by
compositing the engine's `<canvas>` elements from inside its shadow DOM. Input
is re-dispatched as synthetic DOM events on the engine's view element, and text
is mirrored through a hidden textarea with a revision counter. These depend on
Flutter web engine internals; the package is tested against Flutter 3.38.

Not yet supported: accessibility (the view is a bitmap; a semantics bridge is
the planned fix), IME composition, resizing views, platform views, multiple
views, Firefox, Safari.
