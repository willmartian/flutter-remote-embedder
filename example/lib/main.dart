import 'package:flutter/material.dart';
import 'package:remote_embedder/remote_embedder.dart';

// Multi-view mode has no implicit view, so the app is run with runWidget and
// one tree per engine view. This example configures a single view, "popup".
void main() => runWidget(RemoteViewApp(builder: (context) => const RemoteEmbedderApp()));

class RemoteEmbedderApp extends StatelessWidget {
  const RemoteEmbedderApp({super.key});

  @override
  Widget build(BuildContext context) => MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: ThemeData(colorSchemeSeed: Colors.indigo, useMaterial3: true),
        home: const HomePage(),
      );
}

class HomePage extends StatefulWidget {
  const HomePage({super.key});

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  final _controller = TextEditingController();
  final _items = List.generate(40, (i) => 'Vault item ${i + 1}');
  int _taps = 0;
  String _submitted = '';
  bool _locked = false;

  @override
  void initState() {
    super.initState();
    _controller.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _lock() {
    setState(() => _locked = true);
    // The next idle snapshot will be of the lock screen, never of the vault.
    RemoteEmbedder.clearSnapshot();
  }

  @override
  Widget build(BuildContext context) {
    if (_locked) {
      return Scaffold(
        body: Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.lock, size: 64),
              const SizedBox(height: 16),
              const Text('Vault locked'),
              const SizedBox(height: 16),
              FilledButton(
                onPressed: () => setState(() => _locked = false),
                child: const Text('Unlock'),
              ),
            ],
          ),
        ),
      );
    }

    final query = _controller.text.toLowerCase();
    final visible = _items.where((i) => i.toLowerCase().contains(query)).toList();

    return Scaffold(
      appBar: AppBar(
        title: const Text('Remote embedder'),
        actions: [
          IconButton(
            tooltip: 'Lock',
            icon: const Icon(Icons.lock_outline),
            onPressed: _lock,
          ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 16, 16, 8),
            child: TextField(
              controller: _controller,
              decoration: const InputDecoration(
                labelText: 'Search',
                prefixIcon: Icon(Icons.search),
                border: OutlineInputBorder(),
              ),
              onSubmitted: (v) => setState(() => _submitted = v),
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: Row(
              children: [
                Text('Taps: $_taps'),
                const SizedBox(width: 16),
                if (_submitted.isNotEmpty)
                  Expanded(
                    child: Text('Submitted: $_submitted', overflow: TextOverflow.ellipsis),
                  ),
                const Spacer(),
                FilledButton.tonal(
                  onPressed: () => setState(() => _taps++),
                  child: const Text('Tap me'),
                ),
              ],
            ),
          ),
          const Divider(),
          Expanded(
            child: ListView.builder(
              itemCount: visible.length,
              itemBuilder: (context, i) => ListTile(
                leading: CircleAvatar(child: Text('${_items.indexOf(visible[i]) + 1}')),
                title: Text(visible[i]),
                trailing: const Icon(Icons.chevron_right),
                onTap: () => ScaffoldMessenger.of(context)
                  ..hideCurrentSnackBar()
                  ..showSnackBar(SnackBar(content: Text('Opened ${visible[i]}'))),
              ),
            ),
          ),
        ],
      ),
      floatingActionButton: FloatingActionButton(
        onPressed: () => setState(() => _taps++),
        child: const Icon(Icons.add),
      ),
    );
  }
}
