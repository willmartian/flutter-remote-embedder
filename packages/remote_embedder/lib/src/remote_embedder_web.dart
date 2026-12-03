import 'dart:async';
import 'dart:js_interop';
import 'dart:ui_web' as ui_web;

import 'package:flutter/widgets.dart';

@JS('remoteEmbedder')
external _RemoteEmbedderJS? get _runtime;

extension type _RemoteEmbedderJS(JSObject _) implements JSObject {
  external bool get attached;
  external JSArray<JSString> get attachedViews;
  external JSPromise<JSAny?> clearSnapshot();
  external JSPromise<JSAny?> snapshotNow();
  external void setSnapshotsEnabled(bool enabled);
  external void addAttachListener(JSFunction listener);
}

extension type _InitialData(JSObject _) implements JSObject {
  external JSString? get view;
}

/// Web implementation backed by `window.remoteEmbedder`, which the runtime's
/// `embedder.js` installs in the offscreen document before the engine boots.
class RemoteEmbedder {
  RemoteEmbedder._();

  static StreamController<bool>? _attachController;

  static bool get isActive => _runtime != null;

  static bool get isAttached => _runtime?.attached ?? false;

  static List<String> get attachedViews =>
      _runtime?.attachedViews.toDart.map((s) => s.toDart).toList() ?? const [];

  /// The configured name of the engine view that contains [context]. The
  /// runtime passes it as the view's initial data when it adds the view.
  static String? viewName(BuildContext context) {
    final data = ui_web.views.getInitialData(View.of(context).viewId);
    if (data == null) return null;
    return (data as _InitialData).view?.toDart;
  }

  static Stream<bool> get onAttachChanged {
    final runtime = _runtime;
    if (runtime == null) return const Stream.empty();
    return (_attachController ??= _listen(runtime)).stream;
  }

  static StreamController<bool> _listen(_RemoteEmbedderJS runtime) {
    final controller = StreamController<bool>.broadcast();
    runtime.addAttachListener(((JSString _, JSBoolean attached) => controller.add(attached.toDart)).toJS);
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
