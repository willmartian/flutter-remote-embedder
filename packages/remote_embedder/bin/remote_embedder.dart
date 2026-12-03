import 'dart:convert';
import 'dart:io';
import 'dart:isolate';

import 'package:args/command_runner.dart';
import 'package:path/path.dart' as p;
import 'package:yaml/yaml.dart';

Future<void> main(List<String> args) async {
  final runner = CommandRunner<void>('remote_embedder', 'Build Chrome extensions whose UI is a persistent Flutter engine.')
    ..addCommand(InitCommand())
    ..addCommand(BuildCommand());
  try {
    await runner.run(args);
  } on UsageException catch (e) {
    stderr.writeln(e);
    exit(64);
  } on _Failure catch (e) {
    stderr.writeln('error: ${e.message}');
    exit(1);
  }
}

class _Failure implements Exception {
  _Failure(this.message);
  final String message;
}

const _configFile = 'remote_embedder.yaml';
const _runtimeFiles = ['embedder.js', 'background.js', 'remote-view.js'];

Future<String> _packageFile(String relative) async {
  final uri = await Isolate.resolvePackageUri(Uri.parse('package:remote_embedder/$relative'));
  if (uri == null) throw _Failure('cannot resolve package:remote_embedder/$relative');
  return File.fromUri(uri).readAsString();
}

class Config {
  Config(this.raw);
  final YamlMap raw;

  static Config load() {
    final file = File(_configFile);
    if (!file.existsSync()) throw _Failure('$_configFile not found. Run `dart run remote_embedder init` first.');
    return Config(loadYaml(file.readAsStringSync()) as YamlMap);
  }

  T _get<T>(List<String> path, T fallback) {
    dynamic node = raw;
    for (final key in path) {
      if (node is! YamlMap || !node.containsKey(key)) return fallback;
      node = node[key];
    }
    return node is T ? node : fallback;
  }

  String get extensionDir => _get(['extension_dir'], 'extension');
  String get outputDir => _get(['output_dir'], 'build/extension');

  Map<String, Object> _views() {
    final raw = _get<YamlMap?>(['views'], null);
    if (raw == null || raw.isEmpty) throw _Failure('$_configFile must declare at least one entry under `views:`');
    return {
      for (final entry in raw.entries)
        entry.key.toString(): {
          'width': (entry.value as YamlMap)['width'] ?? 400,
          'height': (entry.value as YamlMap)['height'] ?? 600,
          // A dynamic view is a template: each element key gets its own engine
          // view, removed this long after its last element goes away.
          if ((entry.value as YamlMap)['dynamic'] == true) ...{
            'dynamic': true,
            'keepAliveMs': (entry.value as YamlMap)['keep_alive_ms'] ?? 30000,
          },
        },
    };
  }

  /// The JSON object exposed to the runtime as `REMOTE_EMBEDDER_CONFIG`.
  Map<String, Object> toRuntimeConfig() => {
        'channel': _get(['channel'], 'remote-embedder'),
        'devicePixelRatio': _get(['device_pixel_ratio'], 2),
        'background': _get(['background'], '#ffffff'),
        'views': _views(),
        'snapshot': {
          'enabled': _get(['snapshot', 'enabled'], true),
          'idleMs': _get(['snapshot', 'idle_ms'], 250),
          'quality': _get(['snapshot', 'quality'], 0.85),
          'keyPrefix': 'remoteEmbedder.snapshot.',
        },
        'offscreen': {
          'url': 'flutter/offscreen.html',
          'justification': _get(['offscreen', 'justification'], 'Hosts a persistent Flutter engine whose frames are streamed to extension pages.'),
        },
        'messages': {
          'ensureOffscreen': 'remote-embedder:ensure-offscreen',
          'snapshot': 'remote-embedder:snapshot',
          'clearSnapshot': 'remote-embedder:clear-snapshot',
          'suspendView': 'remote-embedder:suspend',
          'resumeView': 'remote-embedder:resume',
          'hostDrag': 'remote-embedder:host-drag',
        },
      };
}

class InitCommand extends Command<void> {
  @override
  final name = 'init';
  @override
  final description = 'Scaffold remote_embedder.yaml, an extension/ directory, and web/flutter_bootstrap.js. Never overwrites.';

  @override
  Future<void> run() async {
    if (!File('pubspec.yaml').existsSync()) throw _Failure('run this from the root of a Flutter project');
    await _write(_configFile, await _packageFile('templates/remote_embedder.yaml'));
    await _write('web/flutter_bootstrap.js', await _packageFile('templates/flutter_bootstrap.js'));
    for (final f in ['manifest.json', 'background.js', 'popup.html']) {
      await _write(p.join('extension', f), await _packageFile('templates/$f'));
    }
    stdout.writeln('Next: edit extension/manifest.json, then `dart run remote_embedder build`.');
  }

  Future<void> _write(String path, String content) async {
    final file = File(path);
    if (file.existsSync()) {
      stdout.writeln('  exists   $path');
      return;
    }
    await file.create(recursive: true);
    await file.writeAsString(content);
    stdout.writeln('  created  $path');
  }
}

class BuildCommand extends Command<void> {
  BuildCommand() {
    argParser
      ..addFlag('release', defaultsTo: true, help: 'Pass --release (or --profile with --no-release) to flutter build web.')
      ..addFlag('flutter-build', defaultsTo: true, help: 'Run flutter build web. Disable to only reassemble the extension.')
      ..addMultiOption('flutter-arg', help: 'Extra argument for flutter build web (repeatable).');
  }

  @override
  final name = 'build';
  @override
  final description = 'Build the Flutter app and assemble a loadable unpacked extension.';

  @override
  Future<void> run() async {
    final config = Config.load();
    final extensionDir = Directory(config.extensionDir);
    if (!extensionDir.existsSync()) throw _Failure('${config.extensionDir}/ not found. Run `dart run remote_embedder init`.');
    if (!File('web/flutter_bootstrap.js').existsSync()) throw _Failure('web/flutter_bootstrap.js is missing. Run `dart run remote_embedder init`.');
    _checkManifest(p.join(config.extensionDir, 'manifest.json'));

    if (argResults!.flag('flutter-build')) {
      final args = [
        'build',
        'web',
        argResults!.flag('release') ? '--release' : '--profile',
        '--no-web-resources-cdn',
        '--pwa-strategy=none',
        ...argResults!.multiOption('flutter-arg'),
      ];
      stdout.writeln('> flutter ${args.join(' ')}');
      final result = await Process.start('flutter', args, mode: ProcessStartMode.inheritStdio);
      if (await result.exitCode != 0) throw _Failure('flutter build web failed');
    }
    final webBuild = Directory(p.join('build', 'web'));
    if (!webBuild.existsSync()) throw _Failure('build/web not found; run without --no-flutter-build first');

    final out = Directory(config.outputDir);
    if (out.existsSync()) await out.delete(recursive: true);
    await out.create(recursive: true);

    await _copyTree(extensionDir, out);
    await _copyTree(webBuild, Directory(p.join(out.path, 'flutter')));
    await File(p.join(out.path, 'flutter', 'offscreen.html')).writeAsString(await _packageFile('templates/offscreen.html'));

    final runtimeDir = Directory(p.join(out.path, 'remote_embedder'));
    await runtimeDir.create();
    for (final f in _runtimeFiles) {
      await File(p.join(runtimeDir.path, f)).writeAsString(await _packageFile('runtime/$f'));
    }
    final json = const JsonEncoder.withIndent('  ').convert(config.toRuntimeConfig());
    await File(p.join(runtimeDir.path, 'config.js')).writeAsString('// Generated by remote_embedder. Edit remote_embedder.yaml instead.\nself.REMOTE_EMBEDDER_CONFIG = $json;\n');

    stdout.writeln('Built ${p.absolute(out.path)}. Load it as an unpacked extension at chrome://extensions.');
  }

  void _checkManifest(String path) {
    final file = File(path);
    if (!file.existsSync()) throw _Failure('$path not found');
    final manifest = jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
    final permissions = (manifest['permissions'] as List?)?.cast<String>() ?? const [];
    for (final required in ['offscreen', 'storage']) {
      if (!permissions.contains(required)) stderr.writeln('warning: $path: "permissions" should include "$required"');
    }
    final csp = (manifest['content_security_policy'] as Map?)?['extension_pages'] as String? ?? '';
    if (!csp.contains('wasm-unsafe-eval')) {
      stderr.writeln("warning: $path: content_security_policy.extension_pages must allow 'wasm-unsafe-eval' or CanvasKit will not load");
    }
  }

  Future<void> _copyTree(Directory from, Directory to) async {
    await for (final entity in from.list(recursive: true, followLinks: false)) {
      final target = p.join(to.path, p.relative(entity.path, from: from.path));
      if (entity is Directory) {
        await Directory(target).create(recursive: true);
      } else if (entity is File) {
        await File(target).parent.create(recursive: true);
        await entity.copy(target);
      }
    }
  }
}
