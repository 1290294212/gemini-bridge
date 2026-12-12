// Offline, reproducible vendoring. Pass paths to the two existing source checkouts.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isBuiltin } from 'node:module';
import { fileURLToPath } from 'node:url';

const destination = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../vendor');
const revisions = {
  'gemini-app2api': '36523fe7407cee1ae14b83780fa68f7e01081e96',
  'antigravity-add-model': 'c59435e8f7c72eb7c2672f12f773005bdc514b96',
};
const sources = process.argv.slice(2);
if (sources.length !== 2) throw new Error('Usage: node scripts/vendor.mjs GEMINI_CHECKOUT TRANSLATOR_CHECKOUT');

const roots = [
  ['src/native-provider.mjs', 'src/gateway/native-transport.mjs', 'native-wire/oauth-loopback.mjs',
    'src/gateway/quota-transport.mjs', 'src/gateway/subscription-transport.mjs',
    'src/gateway/quota.mjs', 'src/gateway/subscription.mjs'],
  ['dist/proxy/translators/openai.js', 'dist/proxy/translators/utils.js'],
];
for (const [index, name] of ['gemini-app2api', 'antigravity-add-model'].entries()) {
  const source = path.resolve(sources[index]), revision = revisions[name], files = new Map();
  const read = file => execFileSync('git', ['show', `${revision}:${file}`], {
    cwd: source, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const visit = file => {
    if (files.has(file)) return;
    if (!/\.(mjs|js)$/.test(file) || /(^|\/)(test|node_modules|private|state)(\/|$)/.test(file)) {
      throw new Error(`Disallowed runtime file: ${file}`);
    }
    const text = read(file);
    files.set(file, text);
    const imports = /(?:\b(?:import|export)\s+(?:[^'";]*?\s+from\s*)?|\bimport\s*\(|\brequire\s*\()\s*['"]([^'"]+)['"]/g;
    for (const match of text.matchAll(imports)) {
      const specifier = match[1];
      if (isBuiltin(specifier) || specifier === 'electron-log') continue;
      if (!specifier.startsWith('.')) throw new Error(`External runtime dependency: ${specifier}`);
      const relative = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
      if (relative.startsWith('../')) throw new Error('Dependency outside source checkout');
      const candidates = path.extname(relative) ? [relative] : [relative + '.js', relative + '.mjs'];
      const resolved = candidates.find(candidate => {
        try { read(candidate); return true; } catch { return false; }
      });
      if (!resolved) throw new Error(`Missing runtime dependency: ${file}: ${specifier}`);
      visit(resolved);
    }
  };
  roots[index].forEach(visit);
  const target = path.join(destination, name);
  for (const [file, original] of files) {
    let content = original;
    if (name === 'gemini-app2api' && file === 'src/native-provider.mjs') {
      content = content.replace(
        '    const postCompleteGraceMs = context.postCompleteGraceMs === undefined',
        '    const postCompleteGraceMs = context.requireWireCompletion === true ? null : context.postCompleteGraceMs === undefined',
      ).replaceAll(
        "note('early_stop_post_tool_hallucination',",
        "if (context.requireWireCompletion === true) fail('INVALID_NATIVE_RESPONSE');\n" +
        "              note('early_stop_post_tool_hallucination',",
      ).replace(
        "      if (!ended) fail('INCOMPLETE_NATIVE_RESPONSE');",
        "      if (context.requireWireCompletion === true && readExit !== 'wire_end') fail('INCOMPLETE_NATIVE_RESPONSE');\n" +
        "      if (!ended) fail('INCOMPLETE_NATIVE_RESPONSE');",
      ).replace(
        "      const calls = items.filter(item => item.type === 'call').map(item => item.call);",
        "      if (context.requireWireCompletion === true && outputSuppressed) fail('INVALID_NATIVE_RESPONSE');\n" +
        "      const calls = items.filter(item => item.type === 'call').map(item => item.call);",
      ).replace(
        "    let rawText = '', frames = 0, received = 0, observedMode = null, observedThinking = null;",
        "    let rawText = '', frames = 0, received = 0, observedMode = null, observedThinking = null;\n" +
        '    let generationObserved = false;',
      ).replace(
        '          const frameResolved =',
        '          generationObserved ||= hasContentOrComplete || Boolean(info.responseId)\n' +
        '            || Boolean(outputShape.nativeShareableTextBytes || outputShape.nativeThoughtsPresent\n' +
        '              || outputShape.nativeThoughtBytes || outputShape.nativeStructuredOutputPresent || outputShape.nativeRefusalPresent);\n' +
        '          const frameResolved =',
      ).replace(
        '            if (quotaCode) fail(quotaCode, 429);',
        '            if (quotaCode) throw Object.assign(protocolError(quotaCode, 429), {\n' +
        '              quotaRejectedBeforeOutput: !generationObserved && !capturedContinuation,\n' +
        '            });',
      ).replace(
        '      const committedOnFailure = committedOutput();',
        '      if (frames === 0 && (transport.receivedBytes ?? received) === 0\n' +
        "        && ['NATIVE_QUOTA_EXHAUSTED', 'NATIVE_RATE_LIMITED'].includes(safe.code)\n" +
        '        && ((transport.httpStatus ?? httpStatus) === 429 || (transport.grpcStatus ?? grpc) === 8)) {\n' +
        '        safe.quotaRejectedBeforeOutput = true;\n' +
        '      }\n' +
        '      const committedOnFailure = committedOutput();',
      );
    }
    if (name === 'gemini-app2api' && file === 'src/tool-protocol.mjs') {
      content = content.replace('  let pos = 0, nodes = 0;', '')
        .replace("  const bad = (reason = 'invalid_syntax')", "  let pos = 0, nodes = 0;\n  const bad = (reason = 'invalid_syntax')")
        .replace('    error.toolProtocolReason = reason;', '    error.toolProtocolReason = reason;\n    error.jsonCursor = pos;');
    }
    if (name === 'antigravity-add-model') {
      content = content.replace('require("electron-log")', 'require("../../electron-log.cjs")');
      if (file === 'dist/proxy/translators/openai.js') {
        content = content.replace(
          'function mapOpenAIToGemini(openAiRes, modelName, toolSchemas) {',
          'function mapOpenAIToGemini(openAiRes, modelName, toolSchemas, { preserveToolCalls = false } = {}) {',
        ).replace(
          '            args = (0, utils_1.normalizeToolArgs)(tc.function.name, args, toolSchemas);',
          '            // Plugin adapter already validated these exact native tool identities and arguments.\n' +
          '            if (preserveToolCalls) return { functionCall: { name: tc.function.name, args, id: tc.id } };\n' +
          '            args = (0, utils_1.normalizeToolArgs)(tc.function.name, args, toolSchemas);',
        ).replace(
          '    const dsml = parseDSMLToolCalls(text);',
          '    const dsml = preserveToolCalls ? null : parseDSMLToolCalls(text);',
        );
      }
    }
    fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
    fs.writeFileSync(path.join(target, file), content);
  }
  fs.writeFileSync(path.join(target, 'LICENSE'), read('LICENSE'));
  try { fs.writeFileSync(path.join(target, 'NOTICE'), read('NOTICE')); } catch {}
  fs.writeFileSync(path.join(target, 'VENDORED.json'), JSON.stringify({
    repository: `https://github.com/${name === 'gemini-app2api' ? 'ShawTim' : 'vahapogut'}/${name}`,
    revision, files: [...files.keys()].sort(),
  }, null, 2) + '\n');
  if (name === 'antigravity-add-model') {
    fs.writeFileSync(path.join(target, 'package.json'), '{"private":true,"type":"commonjs"}\n');
    fs.writeFileSync(path.join(target, 'dist/electron-log.cjs'),
      '// Local no-op logger: converters need no Electron process or persistent logs.\n' +
      'module.exports = Object.freeze({ info() {}, warn() {}, error() {}, debug() {} });\n');
  }
  console.log(`${name}: ${files.size} runtime files at ${revision}`);
}
