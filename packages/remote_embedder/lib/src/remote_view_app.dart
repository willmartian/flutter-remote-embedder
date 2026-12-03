import 'dart:ui' show FlutterView;

import 'package:flutter/widgets.dart';

import '../remote_embedder.dart' show RemoteEmbedder;

/// Root widget for apps that render one engine view per surface.
///
/// Wraps every view the engine currently has in a [View], and rebuilds when
/// views are added or removed. Use with [runWidget], not [runApp]:
///
/// ```dart
/// runWidget(RemoteViewApp(builder: (context) {
///   return switch (RemoteEmbedder.viewName(context)) {
///     'inline-menu' => const InlineMenuApp(),
///     _ => const MainApp(),
///   };
/// }));
/// ```
///
/// Outside the embedder there is a single implicit view, so the builder runs
/// once and [RemoteEmbedder.viewName] returns null.
class RemoteViewApp extends StatefulWidget {
  const RemoteViewApp({super.key, required this.builder});

  /// Builds the widget tree for one view. Each view gets its own tree, so a
  /// `MaterialApp` per view is the normal shape.
  final WidgetBuilder builder;

  @override
  State<RemoteViewApp> createState() => _RemoteViewAppState();
}

class _RemoteViewAppState extends State<RemoteViewApp> with WidgetsBindingObserver {
  Map<Object, Widget> _views = <Object, Widget>{};

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _updateViews();
  }

  @override
  void didUpdateWidget(RemoteViewApp oldWidget) {
    super.didUpdateWidget(oldWidget);
    _views.clear();
    _updateViews();
  }

  // Adding or removing a view changes the platform's metrics.
  @override
  void didChangeMetrics() => _updateViews();

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  void _updateViews() {
    final next = <Object, Widget>{};
    for (final view in WidgetsBinding.instance.platformDispatcher.views) {
      next[view.viewId] = _views[view.viewId] ?? _createViewWidget(view);
    }
    if (mounted) setState(() => _views = next);
  }

  Widget _createViewWidget(FlutterView view) => View(view: view, child: Builder(builder: widget.builder));

  @override
  Widget build(BuildContext context) => ViewCollection(views: _views.values.toList(growable: false));
}
