// Text signatures for third-party code found inside bundles. Used to tag vendor modules.
// Order matters: first match wins for a group.
export const LIBS = [
  [/class SplitType|SplitType\.(create|split)/, 'splittype'],
  [/player\.vimeo\.com|@vimeo\/player|Vimeo Player/i, 'vimeo_player'],
  [/dayjs|\$isDayjsObject|"YYYY-MM-DDTHH:mm:ssZ"/, 'dayjs'],
  [/unzlibSync|fflate|strFromU8|gunzipSync/, 'fflate'],
  [/class EXRLoader|EXRLoader/, 'three_EXRLoader'],
  [/class GLTFLoader|KHR_materials_|KHR_draco_mesh_compression/, 'three_GLTFLoader'],
  [/class DRACOLoader|draco_decoder/, 'three_DRACOLoader'],
  [/class KTX2Loader|BasisTextureLoader|basis_transcoder/, 'three_KTX2Loader'],
  [/class OrbitControls/, 'three_OrbitControls'],
  [/class EffectComposer|class RenderPass|class ShaderPass/, 'three_postprocessing'],
  [/normalizeWheel|PIXEL_STEP\s*=\s*10/, 'fbjs_normalizeWheel'],
  [/GreenSock|_gsScope|gsap\.registerPlugin|\bScrollTrigger\b.*\bpin\b/, 'gsap'],
  [/lenis-smooth|class Lenis|\blenis\b.*\bvirtualScroll/i, 'lenis'],
  [/react\.dev\/errors|reactjs\.org\/docs\/error-decoder|__SECRET_INTERNALS_DO_NOT_USE|react-dom/, 'react'],
  [/__vue_app__|__v_isRef|__VUE_OPTIONS_API__/, 'vue'],
  [/svelte\/internal|\$\$props|SvelteComponent/, 'svelte'],
  [/jQuery v\d|jquery:\s*"\d/, 'jquery'],
  [/core-js|__core-js_shared__/, 'core-js'],
  [/regeneratorRuntime|_regeneratorRuntime/, 'regenerator'],
  [/swiper-wrapper|class Swiper/, 'swiper'],
  [/framer-motion|MotionValue|useAnimationControls/, 'framer_motion'],
  [/HowlerGlobal|howler\.js/, 'howler'],
  [/lottie-web|bodymovin|LottiePlayer/, 'lottie'],
  [/barba\.js|@barba/i, 'barba'],
  [/babylonjs|BABYLON\./, 'babylon'],
  [/PIXI\.|pixi\.js/i, 'pixi'],
  [/@sentry|Sentry\.init/, 'sentry'],
  [/__lodash_hash_undefined__/, 'lodash'],
  [/ZodError/, 'zod'],
];

// three.js renderer internals that follow the core in hoisted bundles, matched by declared name.
const THREE_NAMES = /^(WebGL[A-Z]\w*|WebXR\w*|setValue\w+|SingleUniform|PureArrayUniform|StructuredUniform|WebGLUniforms|getSingularSetter|getPureArraySetter|PMREMGenerator|ShaderChunk|ShaderLib|UniformsLib|UniformsUtils)$/;

// Only the head of a group is tested: library code starts with its own banner or class,
// while app code that merely mentions a library later must stay app code.
export function libOf(text, name = '') {
  if (name && THREE_NAMES.test(name)) return 'three';
  const head = text.slice(0, 3000);
  for (const [re, lib] of LIBS) if (re.test(head)) return lib;
  return null;
}
