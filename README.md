# flutter-remote-embedder

Run a Flutter web app **once**, in a persistent Chrome extension offscreen
document, and project it into the popup and other extension pages. The popup
never boots Flutter: it receives bitmaps and sends input, so it opens with the
engine already warm, and the last known pixels are painted before the first
frame arrives.

```
┌──────────────────────────────┐   BroadcastChannel    ┌────────────────────────┐
│ offscreen document           │ ───── frames ───────▶ │ popup / side panel /   │
│  Flutter engine (CanvasKit)  │ ◀──── pull/input ──── │ injected iframe page   │
│  remote_embedder/embedder.js │                       │ <remote-flutter-view>  │
└──────────────────────────────┘                       └────────────────────────┘
```

- `packages/remote_embedder/` — the package: JavaScript runtime, `init` and
  `build` CLI, and a small Dart API. See its [README](packages/remote_embedder/README.md).
- `example/` — a Flutter app and extension sources built with the package.

## Try the example

```sh
cd example
flutter pub get
dart run remote_embedder build
```

Load `example/build/extension` as an unpacked extension at `chrome://extensions`
and click the toolbar icon. Branded Google Chrome 137+ ignores
`--load-extension`; use the extensions page, or Chrome for Testing:

```sh
open -n "/path/to/Google Chrome for Testing.app" --args \
  --user-data-dir=/tmp/remote-embedder-profile \
  --load-extension="$PWD/build/extension"
```

## Status

Chrome only. Firefox and Safari have no persistent hidden document; a
background-page host for Firefox and a local-engine fallback for Safari are
planned behind the same `<remote-flutter-view>` element.
