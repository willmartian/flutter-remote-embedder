import 'package:flutter/widgets.dart';

import 'host_edge.dart';

/// Non-web platforms: the embedder never exists.
class RemoteEmbedder {
  RemoteEmbedder._();

  /// The configured name of the engine view that contains [context], or null
  /// when not running inside the embedder (native, `flutter run`).
  static String? viewName(BuildContext context) => null;

  /// The key of the dynamic view surface that contains [context], or null
  /// for a configured view and outside the embedder.
  static String? viewKey(BuildContext context) => null;

  /// Asks the host of [context]'s view to be dragged by the pointer that just
  /// went down: moved, or with [edge], resized from that edge. Call on pointer
  /// down. The element showing the view lets go of the pointer (this app sees
  /// it cancelled) and fires a `hostdrag` event with the edge and where in the
  /// view the drag began; inside an injected frame it also posts that to the
  /// page as a `remote-embedder:host-drag` message. The host follows the
  /// pointer from there until it is released. Ignored if the pointer is
  /// already back up.
  static void beginHostDrag(BuildContext context, [HostEdge? edge]) {}

  /// Names of the views that currently have a remote view attached.
  static List<String> get attachedViews => const [];

  /// Whether the app is running inside the embedder's offscreen document.
  static bool get isActive => false;

  /// Whether a remote view (for example the popup) is currently attached.
  static bool get isAttached => false;

  /// Fires with `true` when a remote view attaches and `false` when it detaches.
  static Stream<bool> get onAttachChanged => const Stream.empty();

  /// Drops the stored snapshot. Call this on lock or logout so stale pixels
  /// can never be shown by the next popup open.
  static Future<void> clearSnapshot() async {}

  /// Stores a snapshot of the current frame immediately instead of waiting
  /// for the idle debounce.
  static Future<void> snapshotNow() async {}

  /// Pauses or resumes snapshots, for screens that must never be stored.
  /// Pausing does not clear an existing snapshot; call [clearSnapshot] too.
  static void setSnapshotsEnabled(bool enabled) {}
}
