// Worker: run webcrack (MIT, j4k0xb/webcrack) isolated from the decode
// process so a native isolated-vm crash or a pathological bundle can be
// terminated by timeout without taking the decode down. No network here:
// webcrack only transforms the code string it is handed; obfuscator.io
// decoder expressions run inside webcrack's own isolated-vm sandbox.
import { parentPort, workerData } from 'node:worker_threads';

try {
  const { webcrack } = await import('webcrack');
  const result = await webcrack(workerData.code, { jsx: workerData.jsx !== false, unpack: workerData.unpack !== false });
  const modules = result.bundle?.modules
    ? [...result.bundle.modules.entries()].map(([id, m]) => ({ id, path: m.path || id, code: m.code }))
    : [];
  parentPort.postMessage({ ok: true, code: result.code, bundleType: result.bundle?.type || null, modules });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String(e?.message || e).slice(0, 300) });
}
