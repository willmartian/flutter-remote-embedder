import 'dart:async';
import 'dart:js_interop';

@JS('remoteEmbedder')
external _RemoteEmbedderJS? get _runtime;

extension type _RemoteEmbedderJS(JSObject _) implements JSObject {
  external bool get attached;
  external JSPromise<JSAny?> clearSnapshot();
  external JSPromise<JSAny?> snapshotNow();
  external void setSnapshotsEnabled(bool enabled);
  external void addAttachListener(JSFunction listener);
}

/// Web implementation backed by `window.remoteEmbedder`, which the runtime's
/// `embedder.js` installs in the offscreen document before the engine boots.
class RemoteEmbedder {
  RemoteEmbedder._();

  static StreamController<bool>? _attachController;

  static bool get isActive => _runtime != null;

  static bool get isAttached => _runtime?.attached ?? false;

  static Stream<bool> get onAttachChanged {
    final runtime = _runtime;
    if (runtime == null) return const Stream.empty();
    return (_attachController ??= _listen(runtime)).stream;
  }

  static StreamController<bool> _listen(_RemoteEmbedderJS runtime) {
    final controller = StreamController<bool>.broadcast();
    runtime.addAttachListener(((JSBoolean attached) => controller.add(attached.toDart)).toJS);
    return controller;
  }

  static Future<void> clearSnapshot() async {
    await _runtime?.clearSnapshot().toDart;
  }

  static Future<void> snapshotNow() async {
    await _runtime?.snapshotNow().toDart;
  }

  static void setSnapshotsEnabled(bool enabled) => _runtime?.setSnapshotsEnabled(enabled);
}
