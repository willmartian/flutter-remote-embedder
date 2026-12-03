# remote_embedder

Build Chrome extensions whose UI is a Flutter app running in a persistent
offscreen document, projected into extension pages through a
`<remote-flutter-view>` element.

## Setup

The package is not on pub.dev. Depend on it by git, pinned to a commit once
you rely on it:

```yaml
dependencies:
  remote_embedder:
    git:
      url: https://github.com/willmartian/flutter-remote-embedder.git
      path: packages/remote_embedder
      ref: main
```

Then scaffold the extension:

```sh
flutter pub get
dart run remote_embedder init
```

`init` creates, and never overwrites:

| File | Purpose |
|---|---|
| `remote_embedder.yaml` | named views and their sizes, device pixel ratio, snapshot policy |
| `web/flutter_bootstrap.js` | boots the engine into the runtime's host element |
| `extension/manifest.json` | permissions `offscreen` + `storage`, CSP with `wasm-unsafe-eval` |
| `extension/background.js` | `importScripts` of the runtime glue |
| `extension/popup.html` | a page containing `<remote-flutter-view>` |

`extension/` is yours. Add pages, scripts, icons, locales as usual. Any page
that loads `remote_embedder/config.js` and `remote_embedder/remote-view.js`
can host a `<remote-flutter-view view="NAME">`, including pages a content
script injects into web sites as iframes (list them under
`web_accessible_resources`).

## Views

The engine runs in multi-view mode: one engine view per entry under `views:`
in `remote_embedder.yaml`, all alive at once in the same warm engine. On the
Dart side, run the app with `runWidget` and `RemoteViewApp`, and pick a tree
per view:

```dart
runWidget(RemoteViewApp(builder: (context) {
  return switch (RemoteEmbedder.viewName(context)) {
    'inline-menu' => const InlineMenuApp(),
    _ => const MainApp(),
  };
}));
```

Natively there is one implicit view and `viewName` returns null, so the same
`main.dart` works everywhere. Views have fixed sizes for now.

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
RemoteEmbedder.isAttached;        // some remote view is currently open
RemoteEmbedder.attachedViews;     // their names
RemoteEmbedder.viewName(context); // which view this widget tree renders
RemoteEmbedder.onAttachChanged;   // Stream<bool>
RemoteEmbedder.clearSnapshot();   // call on lock / logout
RemoteEmbedder.snapshotNow();     // don't wait for the idle debounce
RemoteEmbedder.setSnapshotsEnabled(false);  // pause while showing something that must never be stored
```

All calls are no-ops outside the embedder, so `flutter run` keeps working.

## `<remote-flutter-view>`

Attributes: `view` (default: first configured view), `width`, `height`
(default from config), `debug` (stats overlay).
Properties: `firstFrameMs`, `resumeFrameMs`, `snapshot`. Methods: `suspend()`,
`resume()`. Events: `firstframe`, `snapshot`, `suspend`, `resume`.

A suspended element stops pulling frames and drops its bitmap, while the
engine keeps running; resuming costs one attach and one frame. The element
suspends itself while its tab is hidden. For a surface injected into a web
page, load it as `page.html#suspended` so it starts idle, and have the content
script control it with `frame.contentWindow.postMessage({type:
"remote-embedder:resume"}, "*")` and `"remote-embedder:suspend"`, which is how
a pre-injected menu appears with no load cost.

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
the planned fix), IME composition, resizing views, platform views, Firefox,
Safari.
