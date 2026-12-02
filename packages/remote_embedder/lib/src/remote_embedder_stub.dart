/// Non-web platforms: the embedder never exists.
class RemoteEmbedder {
  RemoteEmbedder._();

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
