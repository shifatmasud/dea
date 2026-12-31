// webcrack (MIT) in the readable stage only: deobfuscate/unminify/unpack/JSX,
// then DEA semantic rename. Shipped code never touched; any webcrack failure
// falls back to the plain readable copy and never breaks decode success.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeReadableEnhanced } from '../lib/webcrack-readable.mjs';
import { parseReadable } from '../lib/readable.mjs';

test('webcrack: obfuscator.io string array decoded, then renamed', async () => {
  const src = `function _0xabc(){const a=['hello world','log'];_0xabc=function(){return a};return _0xabc()}function _0xdef(i){const a=_0xabc();return a[i]}console[_0xdef(1)](_0xdef(0));`;
  const out = await makeReadableEnhanced(src);
  assert.equal(out.webcrack.applied, true);
  assert.match(out.code, /console\.log\(["']hello world["']\)/);
  assert.doesNotMatch(out.code, /_0xdef/);
});

test('webcrack: webpack bundle unpacked into modules', async () => {
  const src = `(()=>{var __webpack_modules__={"./src/msg.js":((__unused_webpack_module,__webpack_exports__,__webpack_require__)=>{__webpack_require__.r(__webpack_exports__);__webpack_require__.d(__webpack_exports__,{msg:()=>msg});const msg='hi';}),"./src/index.js":((__unused_webpack_module,__webpack_exports__,__webpack_require__)=>{__webpack_require__.r(__webpack_exports__);var _m=__webpack_require__("./src/msg.js");console.log(_m.msg);})};var __webpack_module_cache__={};function __webpack_require__(moduleId){var cachedModule=__webpack_module_cache__[moduleId];if(cachedModule!==undefined){return cachedModule.exports}var module=__webpack_module_cache__[moduleId]={exports:{}};__webpack_modules__[moduleId](module,module.exports,__webpack_require__);return module.exports}__webpack_require__.d=(exports,definition)=>{for(var key in definition){if(__webpack_require__.o(definition,key)&&!__webpack_require__.o(exports,key)){Object.defineProperty(exports,key,{enumerable:true,get:definition[key]})}}};__webpack_require__.o=(obj,prop)=>Object.prototype.hasOwnProperty.call(obj,prop);__webpack_require__.r=(exports)=>{Object.defineProperty(exports,'__esModule',{value:true})};var __webpack_exports__=__webpack_require__("./src/index.js");})();`;
  const out = await makeReadableEnhanced(src);
  // Bundle signal gates Wakaru in; webcrack deobfuscate is skipped (no
  // obfuscation signals) unless Wakaru fails and unpack fallback runs.
  assert.equal(out.wakaru.applied, true);
  assert.ok(out.wakaru.modules >= 2 || out.webcrack.bundleModules >= 2,
    `wakaru=${out.wakaru.modules} webcrack=${out.webcrack.bundleModules}`);
  assert.match(out.code, /msg/);
  assert.match(out.code, /export const msg/);
  assert.doesNotMatch(out.code, /__webpack_module_cache__/);
});

test('webcrack: createElement rebuilt as JSX, names still renamed', async () => {
  const src = `const e=(t)=>{const[a,b]=useState(0);return React.createElement('section',{className:'hero-banner',onClick:(u)=>{u.preventDefault();b(a+1)}},t.title)};`;
  const out = await makeReadableEnhanced(src);
  assert.equal(out.webcrack.applied, true);
  assert.match(out.code, /<section className="hero-banner"/);
  assert.match(out.code, /props\.title/);
  assert.match(out.code, /set(State|A)\(state \+ 1\)/); // Wakaru or DEA naming
});

test('webcrack: plain minified sample skipped by gate, renamed, parses', async () => {
  const src = `const e=document.querySelector('.hero');e.addEventListener('click',(t)=>{t.preventDefault();e.classList.add('on')});`;
  const out = await makeReadableEnhanced(src);
  assert.equal(out.webcrack.applied, false);
  assert.ok(out.webcrack.notes.some((n) => /skipped by gate/i.test(n)));
  assert.match(out.code, /element\.addEventListener/);
  assert.match(out.code, /event\.preventDefault/);
  parseReadable(out.code.replace(/^\/\/.*$/gm, ''));
});

test('webcrack: forced failure falls back to plain readable copy', async () => {
  const src = `function _0xabc(){return ['hero']}const e=document.querySelector('.'+_0xabc()[0]);e.addEventListener('click',(t)=>{t.preventDefault()});`;
  const out = await makeReadableEnhanced(src, { forceFail: true });
  assert.equal(out.webcrack.applied, false);
  assert.ok(out.webcrack.notes.some((n) => /fallback/i.test(n)));
  assert.match(out.code, /element\.addEventListener/); // rename still applied
});

test('webcrack: size cap falls back, never throws', async () => {
  const src = 'function _0xabc(){return 1}const e=_0xabc();' + '/*x*/'.repeat(100);
  const out = await makeReadableEnhanced(src, { maxBytes: 50 });
  assert.equal(out.webcrack.applied, false);
  assert.ok(out.webcrack.notes.some((n) => /size|cap/i.test(n)));
});
