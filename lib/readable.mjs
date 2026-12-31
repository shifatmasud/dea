// Readable copy: deterministic, scope-aware semantic rename of minified
// bindings, inferred from usage. This NEVER touches shipped code — it only
// produces a reading copy beside raw/pretty, plus a rename map. Guessed
// names are labelled guessed; original names/comments/types deleted by
// minification cannot be recovered without source maps.
import * as acorn from 'acorn';
import jsx from 'acorn-jsx';
const Parser = acorn.Parser.extend(jsx());

export function parseReadable(src) {
  for (const sourceType of ['module', 'script']) {
    try {
      return Parser.parse(src, {
        ecmaVersion: 'latest', sourceType, allowHashBang: true,
        allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true,
        allowImportExportEverywhere: true,
      });
    } catch (e) { var err = e; }
  }
  throw err;
}

// Conventional short names that already mean something; never rename these.
const KEEP = new Set(('id x y z i j k n m el fn cb ctx err res req obj arr str num val tmp msg btn img src url ' +
  'db io fs os ui ux api css html dom svg gl gpu cpu px ms ok db2').split(' '));
const RESERVED = new Set(('break case catch class const continue debugger default delete do else export extends ' +
  'false finally for function if import in instanceof new null return super switch this throw true try typeof ' +
  'var void while with yield let static await async of get set from as').split(' '));

export const isMinified = (name) =>
  !KEEP.has(name) && !RESERVED.has(name) &&
  (/^[A-Za-z$_][\w$]?$/.test(name) || /^[A-Za-z$_]\d+$/.test(name) || /^_[A-Za-z]$/.test(name) ||
   (/^[a-z]{2}$/.test(name) && !/[aeiou]/.test(name)));

const camel = (s) => s.replace(/[-_\s]+(.)/g, (_, c) => c.toUpperCase()).replace(/[^A-Za-z0-9$]/g, '');
const pascal = (s) => { const c = camel(s); return c ? c[0].toUpperCase() + c.slice(1) : ''; };
const meaningful = (s) => typeof s === 'string' && /^[A-Za-z$_][\w$]{2,}$/.test(s) && !isMinified(s);

// ---------- scope analysis ----------
let scopeSeq = 0;
function makeScope(type, parent, node) {
  return { id: scopeSeq++, type, parent, node, bindings: new Map(), children: [] };
}
function nearestFnScope(scope) {
  let s = scope;
  while (s && s.type !== 'function' && s.type !== 'program') s = s.parent;
  return s || scope;
}

export function analyze(src) {
  const ast = parseReadable(src);
  const root = makeScope('program', null, ast);
  const bindings = [];
  const refs = []; // {node, scope, parent, key}
  const notes = [];
  const tainted = new Set(); // scope ids where eval/with makes rename unsafe
  let withDepth = 0;
  const functions = []; // {node, scope, binding|null, parent}

  function declare(scope, idNode, info = {}) {
    if (!idNode || idNode.type !== 'Identifier') return null;
    let b = scope.bindings.get(idNode.name);
    if (!b) {
      b = { name: idNode.name, scope, decls: [], refs: [], kind: info.kind || 'var',
            init: info.init || null, pattern: info.pattern || null, paramOf: info.paramOf || null, withTainted: withDepth > 0,
            paramIndex: info.paramIndex ?? -1, fnNode: info.fnNode || null, hints: [] };
      scope.bindings.set(idNode.name, b);
      bindings.push(b);
    }
    b.decls.push({ node: idNode, parent: info.parent || null, key: info.key || null });
    if (info.init && !b.init) b.init = info.init;
    if (info.pattern && !b.pattern) b.pattern = info.pattern;
    if (info.paramOf && !b.paramOf) { b.paramOf = info.paramOf; b.paramIndex = info.paramIndex; }
    if (info.fnNode && !b.fnNode) b.fnNode = info.fnNode;
    return b;
  }

  // Bind every identifier in a pattern; visit defaults/computed keys as refs.
  function bindPattern(pat, scope, info, parent) {
    if (!pat) return;
    switch (pat.type) {
      case 'Identifier': declare(scope, pat, { ...info, parent }); break;
      case 'ObjectPattern':
        for (const p of pat.properties) {
          if (p.type === 'RestElement') { bindPattern(p.argument, scope, { ...info, pattern: { rest: true } }, p); continue; }
          if (p.computed) visit(p.key, scope, p, 'key');
          const propName = p.key && (p.key.name || p.key.value);
          bindPattern(p.value, scope, { ...info, pattern: { prop: propName, from: info.init || null } }, p);
        }
        break;
      case 'ArrayPattern':
        pat.elements.forEach((el, i) => el && bindPattern(el, scope,
          { ...info, pattern: { index: i, from: info.init || null } }, pat));
        break;
      case 'RestElement': bindPattern(pat.argument, scope, { ...info, pattern: { rest: true } }, pat); break;
      case 'AssignmentPattern':
        bindPattern(pat.left, scope, info, pat);
        visit(pat.right, scope, pat, 'right');
        break;
      default: visit(pat, scope, parent, null);
    }
  }

  function visitFunction(node, scope, parent, binding) {
    const fnScope = makeScope('function', scope, node);
    scope.children.push(fnScope);
    if (node.type === 'FunctionExpression' && node.id) declare(fnScope, node.id, { kind: 'function-name', fnNode: node });
    node.params.forEach((p, i) => bindPattern(p, fnScope,
      { kind: 'param', paramOf: node, paramIndex: i }, node));
    functions.push({ node, scope: fnScope, binding: binding || null, parent });
    if (node.body) visit(node.body, fnScope, node, 'body');
    return fnScope;
  }

  function taintChain(scope) {
    let s = scope;
    while (s) { tainted.add(s.id); s = s.parent; }
  }

  function visit(node, scope, parent, key) {
    if (!node || typeof node.type !== 'string') return;
    switch (node.type) {
      case 'Program': for (const n of node.body) visit(n, scope, node, 'body'); return;
      case 'BlockStatement': case 'StaticBlock': {
        const s = makeScope('block', scope, node); scope.children.push(s);
        for (const n of node.body) visit(n, s, node, 'body');
        return;
      }
      case 'FunctionDeclaration': {
        const b = node.id ? declare(scope, node.id, { kind: 'function', fnNode: node, parent }) : null;
        visitFunction(node, scope, parent, b);
        return;
      }
      case 'FunctionExpression': case 'ArrowFunctionExpression':
        visitFunction(node, scope, parent, null); return;
      case 'ClassDeclaration': case 'ClassExpression': {
        const b = node.type === 'ClassDeclaration' && node.id
          ? declare(scope, node.id, { kind: 'class', parent }) : null;
        if (node.superClass) visit(node.superClass, scope, node, 'superClass');
        const cs = makeScope('class', scope, node); scope.children.push(cs);
        if (node.type === 'ClassExpression' && node.id) declare(cs, node.id, { kind: 'class-name' });
        for (const m of node.body.body) {
          if (m.computed) visit(m.key, cs, m, 'key');
          if (m.value) visit(m.value, cs, m, 'value');
        }
        if (b) b.classNode = node;
        return;
      }
      case 'VariableDeclaration': {
        const target = node.kind === 'var' ? nearestFnScope(scope) : scope;
        for (const d of node.declarations) {
          bindPattern(d.id, target, { kind: node.kind, init: d.init }, d);
          if (d.init) visit(d.init, scope, d, 'init');
          // remember function/class init on the binding for component hints
          if (d.id.type === 'Identifier' && d.init &&
              /Function|Class/.test(d.init.type)) {
            const b = target.bindings.get(d.id.name);
            if (b) { b.fnNode = d.init; const rec = functions.find((f) => f.node === d.init); if (rec) rec.binding = b; }
          }
        }
        return;
      }
      case 'ImportDeclaration':
        for (const sp of node.specifiers) {
          const b = declare(scope, sp.local, { kind: 'import', parent: sp });
          if (b) b.imported = sp.type === 'ImportSpecifier' ? (sp.imported.name || sp.imported.value) : sp.type;
        }
        return;
      case 'ExportNamedDeclaration': case 'ExportAllDeclaration': case 'ExportDefaultDeclaration': {
        if (node.declaration) visit(node.declaration, scope, node, 'declaration');
        for (const sp of node.specifiers || []) {
          if (sp.local && sp.local.type === 'Identifier' && sp.local.name !== 'default')
            refs.push({ node: sp.local, scope, parent: sp, key: 'local' });
        }
        return;
      }
      case 'CatchClause': {
        const s = makeScope('block', scope, node); scope.children.push(s);
        if (node.param) bindPattern(node.param, s, { kind: 'catch' }, node);
        visit(node.body, s, node, 'body');
        return;
      }
      case 'ForStatement': case 'ForInStatement': case 'ForOfStatement': {
        const s = makeScope('block', scope, node); scope.children.push(s);
        if (node.init) visit(node.init, s, node, 'init');
        if (node.left) {
          if (node.left.type === 'VariableDeclaration') {
            visit(node.left, s, node, 'left');
            for (const d of node.left.declarations)
              if (d.id.type === 'Identifier') {
                const b = s.bindings.get(d.id.name) || nearestFnScope(s).bindings.get(d.id.name);
                if (b) b.loop = node.type === 'ForOfStatement' ? 'item' : 'key';
              }
          } else visit(node.left, s, node, 'left');
        }
        if (node.right) visit(node.right, s, node, 'right');
        if (node.test) visit(node.test, s, node, 'test');
        if (node.update) visit(node.update, s, node, 'update');
        visit(node.body, s, node, 'body');
        return;
      }
      case 'WithStatement':
        taintChain(scope);
        if (!notes.some((n) => /with/.test(n))) notes.push('with statement present: bindings visible there are not renamed');
        visit(node.object, scope, node, 'object');
        withDepth++; visit(node.body, scope, node, 'body'); withDepth--;
        return;
      case 'MemberExpression':
        visit(node.object, scope, node, 'object');
        if (node.computed) visit(node.property, scope, node, 'property');
        return;
      case 'Property':
        if (node.computed) visit(node.key, scope, node, 'key');
        visit(node.value, scope, node, 'value');
        return;
      case 'MethodDefinition': case 'PropertyDefinition':
        if (node.computed) visit(node.key, scope, node, 'key');
        if (node.value) visit(node.value, scope, node, 'value');
        return;
      case 'LabeledStatement': visit(node.body, scope, node, 'body'); return;
      case 'BreakStatement': case 'ContinueStatement': return;
      case 'Identifier':
        refs.push({ node, scope, parent, key });
        if (node.name === 'eval' && parent && parent.type === 'CallExpression' && key === 'callee') {
          taintChain(nearestFnScope(scope));
          if (!notes.some((n) => /eval/.test(n))) notes.push('direct eval present: bindings visible there are not renamed');
        }
        return;
      case 'PrivateIdentifier': case 'MetaProperty': case 'Literal': case 'TemplateElement':
      case 'ThisExpression': case 'Super': return;
      default: {
        for (const k of Object.keys(node)) {
          if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
          const v = node[k];
          if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === 'string') visit(c, scope, node, k); }
          else if (v && typeof v.type === 'string') visit(v, scope, node, k);
        }
      }
    }
  }

  visit(ast, root, null, null);

  // Resolve references now that every binding exists (hoisting-safe).
  const unresolved = [];
  for (const r of refs) {
    let s = r.scope, found = null;
    while (s && !found) { found = s.bindings.get(r.node.name) || null; s = s.parent; }
    if (found) { r.binding = found; found.refs.push(r); }
    else unresolved.push(r);
  }
  return { ast, root, bindings, refs, unresolved, notes, tainted, functions };
}

// ---------- inference ----------
const HOOKS = {
  useState: null, useReducer: null, useRef: ['ref', 'useRef result'],
  useMemo: ['memoValue', 'useMemo result'], useCallback: ['callback', 'useCallback result'],
  useContext: ['contextValue', 'useContext result'], useParams: ['params', 'useParams result'],
  useNavigate: ['navigate', 'useNavigate result'], useLocation: ['location', 'useLocation result'],
  useRouter: ['router', 'useRouter result'], useSearchParams: ['searchParams', 'useSearchParams result'],
  useTransition: null, useId: ['elementId', 'useId result'],
};
const NEW_NAMES = [
  [/Scene$/, 'scene'], [/Camera$/, 'camera'], [/Renderer$/, 'renderer'], [/Loader$/, 'loader'],
  [/Vector[234]$/, 'vector'], [/^Group$/, 'group'], [/^Mesh$/, 'mesh'], [/Clock$/, 'clock'],
  [/Raycaster$/, 'raycaster'], [/Texture$/, 'texture'], [/^Worker$/, 'worker'], [/^Map$/, 'map'],
  [/^Set$/, 'set'], [/^Promise$/, 'promise'], [/Error$/, 'error'], [/^Date$/, 'date'],
  [/^RegExp$/, 'regex'], [/^URL$/, 'url'], [/AbortController$/, 'abortController'],
  [/IntersectionObserver$/, 'observer'], [/ResizeObserver$/, 'resizeObserver'],
  [/MutationObserver$/, 'observer'], [/^Audio$/, 'audio'], [/^Image$/, 'image'],
  [/Geometry$/, 'geometry'], [/Material$/, 'material'], [/^Color$/, 'color'],
];
const calleeName = (node) => {
  if (!node || node.type !== 'CallExpression' && node.type !== 'NewExpression') return '';
  const c = node.callee;
  if (c.type === 'Identifier') return c.name;
  if (c.type === 'MemberExpression' && !c.computed) return c.property.name || '';
  return '';
};
const memberProp = (node) =>
  node && node.type === 'MemberExpression' && !node.computed ? (node.property.name || '') : '';

function hint(b, name, confidence, evidence) {
  if (name && !RESERVED.has(name)) b.hints.push({ name, confidence, evidence });
}

function inferFromInit(b, src) {
  const init = b.init;
  // destructured from a call: const [a, b] = useState(..) / const {title: t} = props
  if (b.pattern && b.pattern.from) {
    const from = b.pattern.from;
    const cn = calleeName(from);
    if (b.pattern.prop && meaningful(b.pattern.prop)) {
      hint(b, camel(b.pattern.prop), 'high', `destructured property "${b.pattern.prop}"`);
      return;
    }
    if (cn === 'useState' && b.pattern.index === 0) hint(b, 'state', 'medium', 'useState value');
    else if (cn === 'useState' && b.pattern.index === 1) hint(b, 'setState', 'medium', 'useState setter');
    else if (cn === 'useReducer' && b.pattern.index === 0) hint(b, 'state', 'medium', 'useReducer state');
    else if (cn === 'useReducer' && b.pattern.index === 1) hint(b, 'dispatch', 'medium', 'useReducer dispatch');
    else if (cn === 'useTransition' && b.pattern.index === 0) hint(b, 'isPending', 'medium', 'useTransition pending flag');
    else if (cn === 'useTransition' && b.pattern.index === 1) hint(b, 'startTransition', 'medium', 'useTransition starter');
    else if (b.pattern.rest) hint(b, 'rest', 'low', 'rest element');
    return;
  }
  if (!init) return;
  const node = init.type === 'AwaitExpression' ? init.argument : init;
  const cn = calleeName(node);
  if (node.type === 'NewExpression') {
    for (const [re, name] of NEW_NAMES) if (re.test(cn)) { hint(b, name, 'high', `new ${cn}()`); return; }
    if (meaningful(cn)) hint(b, camel(cn), 'medium', `new ${cn}()`);
    return;
  }
  if (node.type === 'CallExpression') {
    if (cn in HOOKS && HOOKS[cn]) { hint(b, HOOKS[cn][0], 'high', HOOKS[cn][1]); return; }
    if (cn === 'fetch') { hint(b, 'response', 'high', 'fetch() response'); return; }
    if (['querySelector', 'getElementById', 'createElement', 'closest'].includes(cn)) {
      const arg = node.arguments[0];
      if (cn === 'createElement' && arg && arg.type === 'Literal' && arg.value === 'canvas')
        hint(b, 'canvas', 'high', "createElement('canvas')");
      else hint(b, 'element', 'high', `${cn}() result`);
      return;
    }
    if (cn === 'querySelectorAll' || cn === 'getElementsByClassName') { hint(b, 'elements', 'high', `${cn}() result`); return; }
    if (cn === 'getContext') {
      const arg = node.arguments[0];
      const kind = arg && arg.type === 'Literal' ? String(arg.value) : '';
      hint(b, /webgl/.test(kind) ? 'glContext' : 'context', 'high', `getContext(${kind ? `'${kind}'` : ''})`);
      return;
    }
    if (cn === 'json') { hint(b, 'data', 'medium', '.json() result'); return; }
    if (cn === 'text') { hint(b, 'text', 'medium', '.text() result'); return; }
    if (cn === 'addEventListener') return;
    if (/^create[A-Z]/.test(cn) && meaningful(cn.slice(6))) { hint(b, camel(cn.slice(6)), 'medium', `${cn}() result`); return; }
    if (/^get[A-Z]/.test(cn) && meaningful(cn.slice(3))) { hint(b, camel(cn.slice(3)), 'low', `${cn}() result`); return; }
    return;
  }
  if (node.type === 'MemberExpression') {
    const prop = memberProp(node);
    if (prop === 'target' || prop === 'currentTarget') { hint(b, 'element', 'medium', `.${prop}`); return; }
    if (meaningful(prop)) hint(b, camel(prop), 'medium', `assigned from .${prop}`);
    return;
  }
  if (node.type === 'Identifier' && meaningful(node.name)) {
    hint(b, node.name, 'low', `alias of ${node.name}`);
  }
}

function inferFromUsage(b) {
  const props = new Set();
  for (const r of b.refs) {
    const p = r.parent;
    if (p && p.type === 'MemberExpression' && p.object === r.node && !p.computed)
      props.add(p.property.name);
  }
  const has = (...names) => names.some((n) => props.has(n));
  if (b.kind === 'catch') hint(b, 'error', 'high', 'catch parameter');
  if (b.loop === 'item') hint(b, 'item', 'medium', 'for-of loop variable');
  if (b.loop === 'key') hint(b, 'key', 'medium', 'for-in loop variable');
  if (has('preventDefault', 'stopPropagation', 'currentTarget', 'clientX', 'clientY', 'touches', 'changedTouches'))
    hint(b, 'event', 'high', 'event methods/properties used');
  else if (has('target') && has('type')) hint(b, 'event', 'medium', '.target and .type used');
  if (has('classList', 'appendChild', 'textContent', 'querySelector', 'setAttribute', 'dataset'))
    hint(b, 'element', 'high', 'DOM element methods used');
  if (has('getContext')) hint(b, 'canvas', 'high', '.getContext() called on it');
  if (has('render') && has('setSize', 'domElement')) hint(b, 'renderer', 'high', '.render()/.setSize() used');
  if (has('current') && b.hints.some((h) => h.name === 'ref')) { /* already ref */ }
  if (b.paramOf) {
    // callback position hints are added by inferCallbackParams; component props below
  }
}

// Params of known callbacks: items.map((u, i2) => ...), el.addEventListener('x', e => ...),
// promise.then(v => ...), requestAnimationFrame(t => ...)
function inferCallbackParams(ast, bindings, src) {
  const byFn = new Map();
  const walkAll = (node, parent) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression') {
      const cn = calleeName(node);
      node.arguments.forEach((arg) => {
        if (!/Function/.test(arg.type)) return;
        const params = arg.params;
        const give = (i, name, conf, ev) => {
          const p = params[i];
          if (p && p.type === 'Identifier') {
            const b = bindings.find((x) => x.paramOf === arg && x.paramIndex === i);
            if (b) hint(b, name, conf, ev);
          }
        };
        if (['map', 'forEach', 'filter', 'find', 'findIndex', 'some', 'every', 'flatMap'].includes(cn)) {
          give(0, 'item', 'medium', `.${cn}() item parameter`);
          give(1, 'index', 'medium', `.${cn}() index parameter`);
        } else if (cn === 'reduce' || cn === 'reduceRight') {
          give(0, 'accumulator', 'medium', `.${cn}() accumulator`);
          give(1, 'item', 'medium', `.${cn}() item parameter`);
          give(2, 'index', 'medium', `.${cn}() index parameter`);
        } else if (cn === 'addEventListener' || /^on[a-z]+$/.test(cn)) {
          give(0, 'event', 'high', 'event listener parameter');
        } else if (cn === 'then') give(0, 'result', 'low', '.then() result parameter');
        else if (cn === 'catch') give(0, 'error', 'high', '.catch() error parameter');
        else if (cn === 'requestAnimationFrame') give(0, 'timestamp', 'medium', 'requestAnimationFrame timestamp');
      });
      // el.onclick = (e) => ... handled via assignment below
    }
    if (node.type === 'AssignmentExpression' && /Function/.test(node.right.type) &&
        node.left.type === 'MemberExpression' && /^on[a-z]+$/.test(memberProp(node.left))) {
      const p = node.right.params[0];
      if (p && p.type === 'Identifier') {
        const b = bindings.find((x) => x.paramOf === node.right && x.paramIndex === 0);
        if (b) hint(b, 'event', 'high', `${memberProp(node.left)} handler parameter`);
      }
    }
    for (const k of Object.keys(node)) {
      if (k === 'start' || k === 'end') continue;
      const v = node[k];
      if (Array.isArray(v)) { for (const c of v) walkAll(c, node); }
      else if (v && typeof v.type === 'string') walkAll(v, node);
    }
  };
  walkAll(ast, null);
}

// ---------- component hints ----------
const HOOK_RE = /^use[A-Z]/;
function componentInfo(fnNode, src) {
  const body = src.slice(fnNode.start, fnNode.end);
  const hooks = [...body.matchAll(/\b(use[A-Z]\w*)\s*\(/g)].map((m) => m[1]);
  const creates = /\b(createElement|jsx|jsxs|_jsx|_jsxs|h)\s*\(/.test(body);
  const returnsEl = /return\s+(?:jsx|jsxs|_jsx|_jsxs|createElement|h)\s*\(/.test(body) ||
    (fnNode.type === 'ArrowFunctionExpression' && fnNode.body.type === 'CallExpression' &&
     /^(jsx|jsxs|_jsx|_jsxs|createElement|h)$/.test(calleeName(fnNode.body)));
  if (!hooks.length && !creates) return null;
  if (!returnsEl && !hooks.length) return null;
  let name = '', confidence = 'low', evidence = '';
  const display = body.match(/displayName\s*[:=]\s*["']([\w$-]+)["']/);
  const className = body.match(/className\s*[:=]\s*["']([a-z][\w-]*)["']/);
  const testId = body.match(/data-testid\s*[:=]\s*["']([\w-]+)["']/);
  if (display) { name = pascal(display[1]); confidence = 'high'; evidence = `displayName "${display[1]}"`; }
  else if (className) { name = pascal(className[1].split(/\s+/)[0]); confidence = 'medium'; evidence = `className "${className[1]}"`; }
  else if (testId) { name = pascal(testId[1]); confidence = 'medium'; evidence = `data-testid "${testId[1]}"`; }
  else { evidence = hooks.length ? `uses hooks (${[...new Set(hooks)].slice(0, 3).join(', ')})` : 'creates elements'; }
  return { name, confidence, evidence, hooks: [...new Set(hooks)] };
}

// ---------- main ----------
export function makeReadable(src, opts = {}) {
  let analysis;
  try { analysis = analyze(src); }
  catch (e) { return { code: src, renames: [], components: [], notes: [`parse failed: ${e.message}`] }; }
  const { ast, bindings, refs: allRefs, unresolved, notes, tainted, functions } = analysis;

  for (const b of bindings) { inferFromInit(b, src); inferFromUsage(b); }
  inferCallbackParams(ast, bindings, src);

  // Component detection: name the binding (if minified) + props param.
  const components = [];
  let anonCount = 0;
  for (const f of functions) {
    const info = componentInfo(f.node, src);
    if (!info) continue;
    const binding = f.binding;
    let name = info.name;
    if (!name && binding && !isMinified(binding.name)) name = binding.name;
    if (!name) name = `Component${++anonCount}`;
    const guessed = !binding || binding.name !== name;
    components.push({ name, guessed, confidence: info.confidence, evidence: info.evidence,
                      hooks: info.hooks, original: binding ? binding.name : null });
    if (binding && isMinified(binding.name) && info.name)
      hint(binding, info.name, info.confidence, `component name guessed from ${info.evidence}`);
    const first = f.node.params[0];
    if (first && first.type === 'Identifier') {
      const pb = bindings.find((x) => x.paramOf === f.node && x.paramIndex === 0);
      if (pb) hint(pb, 'props', 'medium', 'first parameter of a component');
    }
  }

  // Pick a name per minified binding, collision/capture-safe, deterministic.
  const takenInScope = (scope) => new Set([...scope.bindings.keys()]);
  const chosen = new Map(); // binding -> {new, confidence, evidence}
  const ordered = [...bindings].sort((a, b) =>
    (a.decls[0]?.node.start ?? 0) - (b.decls[0]?.node.start ?? 0));
  for (const b of ordered) {
    if (!isMinified(b.name) || !b.hints.length) continue;
    if (b.withTainted) continue;
    { let s = b.scope, bad = false; while (s) { if (tainted.has(s.id)) { bad = true; break; } s = s.parent; } if (bad) continue; }
    const best = [...b.hints].sort((x, y) =>
      ({ high: 0, medium: 1, low: 2 }[x.confidence] - { high: 0, medium: 1, low: 2 }[y.confidence]))[0];
    if (best.name === b.name) continue;
    // candidate must not capture refs or shadow a referenced global
    const captures = (candidate) => {
      { let s = b.scope; while (s) { if (s.bindings.has(candidate) && candidate !== b.name) return true; s = s.parent; } }
      for (const r of b.refs) {
        let s = r.scope;
        while (s && s !== b.scope) { if (s.bindings.has(candidate)) return true; s = s.parent; }
      }
      // renaming must not shadow a referenced outer/global name inside this scope
      for (const u of allRefs) {
        if (u.node.name !== candidate || u.binding === b) continue;
        let s = u.scope;
        while (s) { if (s === b.scope) return true; s = s.parent; }
      }
      for (const [other, c] of chosen) {
        if (c.new !== candidate) continue;
        let s = b.scope; while (s) { if (s === other.scope) return true; s = s.parent; }
        s = other.scope; while (s) { if (s === b.scope) return true; s = s.parent; }
      }
      for (const [other, c] of chosen) if (other.scope === b.scope && c.new === candidate) return true;
      return false;
    };
    let candidate = best.name, n = 2;
    while (captures(candidate)) candidate = `${best.name}${n++}`;
    chosen.set(b, { new: candidate, confidence: best.confidence, evidence: best.evidence });
  }

  // Apply edits at identifier ranges only.
  const edits = [];
  for (const [b, c] of chosen) {
    for (const d of b.decls) {
      let text = c.new;
      const p = d.parent;
      if (p && p.type === 'Property' && p.shorthand && p.value === d.node)
        text = `${p.key.name || p.key.value}: ${c.new}`;
      if (p && p.type === 'ImportSpecifier' && (p.imported.name || p.imported.value) === b.name)
        text = `${b.name} as ${c.new}`;
      edits.push({ start: d.node.start, end: d.node.end, text });
    }
    for (const r of b.refs) {
      let text = c.new;
      const p = r.parent;
      if (p && p.type === 'Property' && p.shorthand && p.value === r.node)
        text = `${p.key.name || p.key.value}: ${c.new}`;
      if (p && p.type === 'ExportSpecifier' && p.local === r.node &&
          (p.exported.name || p.exported.value) === b.name)
        text = `${c.new} as ${b.name}`;
      edits.push({ start: r.node.start, end: r.node.end, text });
    }
  }
  edits.sort((a, b) => b.start - a.start);
  let code = src;
  for (const e of edits) code = code.slice(0, e.start) + e.text + code.slice(e.end);

  const renames = [...chosen].map(([b, c]) => ({
    old: b.name, new: c.new, confidence: c.confidence, evidence: c.evidence,
    kind: b.kind, refs: b.refs.length,
  })).sort((a, b) => a.old.localeCompare(b.old) || a.new.localeCompare(b.new));

  // Safety net: readable copy must still parse, else keep the original.
  try { parseReadable(code); }
  catch (e) {
    return { code: src, renames: [], components, notes: [...notes, `rename reverted, result did not parse: ${e.message}`] };
  }

  if (components.length || renames.length) {
    const header = ['// DEA readable copy — guessed names, not original source. Shipped code is untouched.'];
    for (const comp of components)
      header.push(`// component ${comp.name} (${comp.guessed ? 'guessed, ' : ''}${comp.confidence} confidence: ${comp.evidence})`);
    if (renames.length) header.push(`// ${renames.length} minified name(s) renamed from usage; see _readable/rename-map.json`);
    code = header.join('\n') + '\n' + code;
  }
  return { code, renames, components, notes };
}
