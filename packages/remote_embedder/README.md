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
`main.dart` works everywhere.

### Dynamic views

A view marked `dynamic` is a template rather than a single surface: every
distinct `key` an element asks for gets an engine view of its own, made on the
first attach and removed `keep_alive_ms` after the last element showing it
goes away. Use it for surfaces that come and go, one per record, such as notes
pinned to web pages:

```yaml
views:
  note:
    dynamic: true
    width: 280                  # default size; an element's width/height win
    height: 280
    keep_alive_ms: 60000
```

```html
<remote-flutter-view view="note" key="note-42"></remote-flutter-view>
```

Two elements with the same key show the same surface. On the Dart side,
`RemoteEmbedder.viewKey(context)` returns the key, so the builder can build
that record's tree.

### Size

An element's `width` and `height` attributes can change at any time; the
engine view is resized to match.

### Host drags

A view that draws its own handles can ask its host to move or resize it with
`RemoteEmbedder.beginHostDrag(context)` (or `beginHostDrag(context, HostEdge.se)`
for an edge), called on pointer down. The element lets go of the pointer, so
the app sees it cancelled, and fires a `hostdrag` event; inside an injected
frame it also posts `{type: "remote-embedder:host-drag", phase, edge, x, y,
screenX, screenY}` to the page. `phase` is `start`, then `move` and `end` for
as long as the pointer stays over the element.

A frame cannot follow the pointer past its own edge, and one that moves under
the pointer reports positions against where it has already moved to. So on
`start` the page should take over: set the frame's `pointer-events` to `none`,
lay a transparent sheet over itself, and track the pointer in screen
coordinates (which mean the same in the frame and the page) until it is
released. Treat a `move` or `end` from the frame as a fallback.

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
RemoteEmbedder.viewKey(context);  // which surface of a dynamic view
RemoteEmbedder.beginHostDrag(context, [edge]);  // let the host move or resize the view
RemoteEmbedder.onAttachChanged;   // Stream<bool>
RemoteEmbedder.clearSnapshot();   // call on lock / logout
RemoteEmbedder.snapshotNow();     // don't wait for the idle debounce
RemoteEmbedder.setSnapshotsEnabled(false);  // pause while showing something that must never be stored
```

All calls are no-ops outside the embedder, so `flutter run` keeps working.

## `<remote-flutter-view>`

Attributes: `view` (default: first configured view), `key` (required for a
dynamic view), `width`, `height` (default from config; may change), `debug`
(stats overlay).
Properties: `firstFrameMs`, `resumeFrameMs`, `snapshot`. Methods: `suspend()`,
`resume()`. Events: `firstframe`, `snapshot`, `suspend`, `resume`, `hostdrag`.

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
`devicePixelRatio`, `requestAnimationFrame` and `ResizeObserver` before the
engine loads, since hidden documents never get rendering opportunities. The
engine learns about a view added after boot, and about a resize, only through
its host's `ResizeObserver`, so the shim reports on `observe()` and whenever
the runtime resizes a host. CanvasKit can present a frame after the tick that
drew it, so views keep being captured for a short while after any frame. Frames are captured by
compositing the engine's `<canvas>` elements from inside its shadow DOM. Input
is re-dispatched as synthetic DOM events on the engine's view element, and text
is mirrored through a hidden textarea with a revision counter. These depend on
Flutter web engine internals; the package is tested against Flutter 3.38 and
3.47.

Not yet supported: accessibility (the view is a bitmap; a semantics bridge is
the planned fix), IME composition, platform views, Firefox,
Safari.
