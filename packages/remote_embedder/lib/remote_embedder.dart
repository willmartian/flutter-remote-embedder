/// Talk to the remote embedder runtime from inside the Flutter app.
///
/// All calls are no-ops when the app is not running inside the embedder's
/// offscreen document (for example during `flutter run`).
library;

export 'src/remote_embedder_stub.dart' if (dart.library.js_interop) 'src/remote_embedder_web.dart';
export 'src/host_edge.dart';
export 'src/remote_view_app.dart';
