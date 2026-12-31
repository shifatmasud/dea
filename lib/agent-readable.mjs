// Agent-readable copies of binary/runtime artifacts. Reading copies only:
// shipped code and dist never read these. Large WASM becomes chunked WAT
// parts (agent-sized) plus a function index, instead of being skipped.
import crypto from 'node:crypto';

export const WAT_PART_BYTES = 240 * 1024;

// Split WAT text into parts of at most ~cap bytes, breaking only at line
// boundaries, and index every top-level (func $name ...) to its part+line.
export function chunkWat(wat, cap = WAT_PART_BYTES) {
  const lines = wat.split('\n');
  const parts = [];
  const index = [];
  let cur = '';
  let curBytes = 0;
  let lineInPart = 0;
  const flush = () => { if (cur) { parts.push(cur); cur = ''; curBytes = 0; lineInPart = 0; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] + (i < lines.length - 1 ? '\n' : '');
    const bytes = Buffer.byteLength(line);
    if (cur && curBytes + bytes > cap) flush();
    const m = line.match(/^\s*\(func\s+(\$[^\s()]+)?/);
    if (m) index.push({ name: m[1] || `(func ${index.length})`, part: parts.length + 1, line: lineInPart + 1 });
    cur += line;
    curBytes += bytes;
    lineInPart++;
  }
  flush();
  return { parts, index, totalBytes: Buffer.byteLength(wat) };
}

export function shaderMeta(text) {
  const kind = /gl_Position/.test(text) ? 'vert' : 'frag';
  const names = (re) => [...new Set([...text.matchAll(re)].map((m) => m[1]))];
  return {
    kind,
    uniforms: names(/uniform\s+(?:highp\s+|mediump\s+|lowp\s+)?\w+(?:\s*\[\d+\])?\s+(\w+)/g),
    attributes: names(/(?:attribute|in)\s+(?:highp\s+|mediump\s+|lowp\s+)?\w+\s+(\w+)\s*;/g),
    hash: crypto.createHash('sha256').update(text).digest('hex').slice(0, 12),
    bytes: Buffer.byteLength(text),
  };
}

// Unity WebGL builds: product/company/version live in the loader config and
// framework JS; build files are .wasm/.data/.framework.js/.loader.js.
export function unityMetadata(files, loaderText = '') {
  const build = files.filter((f) => /\.(wasm|data|framework\.js|loader\.js|symbols\.json)$/i.test(f.path));
  const isUnity = /createUnityInstance|UnityLoader|unityInstance/i.test(loaderText)
    || build.some((f) => /\.data$/i.test(f.path)) && build.some((f) => /\.wasm$/i.test(f.path));
  if (!isUnity) return null;
  const grab = (key) => loaderText.match(new RegExp(`${key}\\s*[:=]\\s*["']([^"']{1,80})["']`))?.[1] || null;
  return {
    engine: 'Unity',
    productName: grab('productName'),
    companyName: grab('companyName'),
    productVersion: grab('productVersion'),
    unityVersion: loaderText.match(/\b(20\d{2}\.\d+\.\d+[a-z]\d+)\b/)?.[1] || null,
    files: build.map((f) => ({ path: f.path, bytes: f.bytes })),
    note: 'Shaders Unity compiles at runtime are captured live under shaders/runtime/; the .wasm reading copy is chunked WAT under wasm/. Original C#/ShaderLab source is not in the build.',
  };
}
