import { FOLDS, WAVES, MARGIN, RENDER_SCALE } from './curtain'

// The curtain as a fragment shader: the folds, ripple and roaming spotlight of
// ./curtain.js worked out for every pixel on the graphics card, so a frame costs
// the CPU almost nothing and never has to be uploaded to the compositor. Lighting
// each pixel also buys what the pre-shaded sprite can't do: the spotlight falls on
// the side of each fold that faces it, the pile of the velvet catches it, and dust
// drifts through the beam. The vignette and film grain are drawn here too, which
// spares the page two more full-screen layers (their CSS versions in marquee.css
// are for the fallback; keep them alike). Dithered, so the dark gradients don't band.
//
// ./curtain.js stays as the fallback where WebGL is missing or itself emulated in
// software; keep the two in step (they share FOLDS and WAVES).

// Seconds of dust drift before the pattern repeats; long enough not to be noticed,
// short enough to keep precision in the shader
const DUST_LOOP_MS = 600000

const VERTEX = `
attribute vec2 corner;
void main() { gl_Position = vec4(corner, 0.0, 1.0); }`

const f = (n) => Number(n).toFixed(8)
const TAU = Math.PI * 2
const ampSum = FOLDS.reduce((s, c) => s + c.amp, 0)
const slopeMax = FOLDS.reduce((s, c) => s + c.amp * (TAU / c.lam), 0)

const FRAGMENT = `
precision highp float;
uniform vec2 size;        // page px
uniform vec3 velvet;
uniform vec3 sheen;
uniform vec2 wavePhase;
uniform float drift;      // phase of the slow whole-curtain sway
uniform vec2 spotAt;      // page px
uniform float spotLevel;
uniform float ambient;
uniform float dustTime;   // seconds
uniform float moving;     // 0 for the still frame

float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

// Specks on a drifting grid, one per cell at most, each twinkling at its own pace
float dust(vec2 p, float cell, vec2 speed) {
  vec2 g = (p + speed * dustTime) / cell;
  vec2 id = floor(g);
  float seed = hash(id);
  vec2 at = 0.2 + 0.6 * vec2(hash(id + 17.0), hash(id + 41.0));
  float r = length(g - id - at) * cell;
  float lit = smoothstep(0.62, 1.0, seed);
  return lit * (1.0 - smoothstep(0.4, 3.2, r)) * (0.55 + 0.45 * sin(dustTime * (0.5 + seed) + seed * 40.0));
}

void main() {
  vec2 page = vec2(gl_FragCoord.x, 0.0) / ${f(RENDER_SCALE)};
  page.y = size.y - gl_FragCoord.y / ${f(RENDER_SCALE)};
  float yn = page.y / size.y;

  // Ripple: where on the resting curtain does this pixel's velvet come from?
  // The displacement is small and smooth, so two refinements settle it.
  float reach = moving * (0.45 + 0.55 * yn);           // the hem moves most
  float sway = moving * 3.0 * sin(drift + yn * 2.2);
  float x0 = page.x * ${f(RENDER_SCALE)} + ${f(MARGIN)};
  float sx = x0;
  float squeeze = 0.0;
  for (int i = 0; i < 3; i++) {
    float a = ${f(TAU / WAVES[0].lam)} * sx + wavePhase.x + ${f(WAVES[0].tilt)} * yn;
    float b = ${f(TAU / WAVES[1].lam)} * sx + wavePhase.y + ${f(WAVES[1].tilt)} * yn;
    squeeze = -reach * (${f(WAVES[0].amp * TAU / WAVES[0].lam)} * cos(a) + ${f(WAVES[1].amp * TAU / WAVES[1].lam)} * cos(b));
    sx = x0 - sway - reach * (${f(WAVES[0].amp)} * sin(a) + ${f(WAVES[1].amp)} * sin(b));
  }

  // Folds, gathered a little tighter at the top, as if hung from a rail
  float gather = 1.0 - 0.12 * (1.0 - yn) * (1.0 - yn);
  float xf = ((sx - ${f(MARGIN)}) / ${f(RENDER_SCALE)} - size.x * 0.5) * gather + size.x * 0.5;
  float height = 0.0;
  float slope = 0.0;
${FOLDS.map(c => `  {
    float a = ${f(TAU / c.lam)} * xf + ${f(c.ph)} + yn * ${f(c.drift)};
    height += ${f(c.amp)} * cos(a);
    slope -= ${f(c.amp * TAU / c.lam)} * sin(a) * gather;
  }`).join('\n')}
  slope *= ${f(1.7 / slopeMax)};                        // steepest fold flank ~60 degrees
  float nz = inversesqrt(1.0 + slope * slope);
  float nx = -slope * nz;
  float depth = height * ${f(0.5 / ampSum)} + 0.5;      // 0 trough, 1 crest

  // Valance shadow at the top edge and a darker hem
  float vert = (0.5 + 0.5 * min(1.0, yn / 0.12)) * (1.0 - 0.25 * max(0.0, (yn - 0.85) / 0.15));
  // Bunched velvet catches more light, stretched velvet dims
  float bunch = clamp(0.85 + squeeze * 1.6, 0.55, 1.0);
  float gloss = pow(1.0 - nz, 1.4) * 0.55 * (0.4 + 0.6 * depth);
  // The pile: fine vertical fibres, fixed to the cloth
  float nap = 0.94 + 0.12 * hash(vec2(floor(sx * 2.0), floor(page.y * 0.125)));
  float body = (0.3 + 0.7 * depth) * 1.3 * nap;

  // House light: a key a little right of front, everywhere
  float key = 0.16 + 0.84 * max(0.0, nx * 0.34 + nz * 0.94);
  vec3 house = (velvet * key * body + sheen * gloss) * vert;

  // Spotlight: a soft roaming pool, lit from its own centre
  vec2 toSpot = (page - spotAt) / vec2(size.x * 0.4, size.y * 0.62);
  float pool = pow(max(0.0, 1.0 - dot(toSpot, toSpot)), 2.2);
  float side = clamp(-toSpot.x, -1.0, 1.0) * 0.62 + 0.12;
  float lit = 0.16 + 0.84 * max(0.0, nx * side + nz * sqrt(1.0 - side * side));
  float rim = pow(max(0.0, nx * sign(side)), 2.0) * 0.35 * abs(side);
  vec3 spot = (velvet * lit * body + sheen * (gloss + rim)) * vert;

  // The lower viewport falls into shadow so the shelves sit on a quiet stage
  float fade = yn < 0.45 ? mix(1.0, 0.8, yn / 0.45) : mix(0.8, 0.3, (yn - 0.45) / 0.55);

  float houseA = ambient * bunch;
  float spotA = spotLevel * bunch * pool;
  vec3 colour = min(house, 1.0) * houseA + min(spot, 1.0) * spotA;

  // Vignette. The stage behind is its colour, so thinning the curtain is the same
  // as laying the shadow over it.
  float edge = length((page / size - vec2(0.5, 0.4)) / vec2(0.8, 0.7));
  fade *= 1.0 - 0.55 * clamp((edge - 0.55) / 0.45, 0.0, 1.0);

  float motes = moving * pool * (dust(page, 90.0, vec2(5.0, -7.0)) + 0.7 * dust(page + 300.0, 56.0, vec2(-4.0, -4.0)));
  colour += mix(sheen, vec3(1.0), 0.35) * motes * 0.32;

  colour *= fade;
  colour += (hash(gl_FragCoord.xy + fract(dustTime) * 61.0) - 0.5) / 255.0;
  float alpha = clamp((houseA + spotA + motes * 0.32) * fade, 0.0, 1.0);

  // Film grain, re-seeded with every frame like a print running through the gate
  float grain = 0.045 * (0.25 + 0.4 * hash(gl_FragCoord.xy + 7.0 + 89.0 * fract(dustTime * 0.731)));
  colour = clamp(colour, 0.0, alpha) * (1.0 - grain) + vec3(1.0, 0.95, 0.86) * grain;
  alpha += (1.0 - alpha) * grain;
  gl_FragColor = vec4(min(colour, alpha), alpha);
}`

const UNIFORMS = ['size', 'velvet', 'sheen', 'wavePhase', 'drift', 'spotAt', 'spotLevel', 'ambient', 'dustTime', 'moving']

function buildProgram(gl) {
  const program = gl.createProgram()
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
    const shader = gl.createShader(type)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null
  return program
}

const CONTEXT = {
  alpha: true,
  premultipliedAlpha: true,
  antialias: false,
  depth: false,
  stencil: false,
  powerPreference: 'low-power',
  // A software rasteriser would cost more than the canvas fallback
  failIfMajorPerformanceCaveat: true,
}

/**
 * Whether the shader builds here. Asked of a throwaway canvas (`probe`): once a
 * canvas has handed out a WebGL context it can't fall back to 2D.
 */
export function supportsGL(probe) {
  try {
    const gl = probe.getContext('webgl', CONTEXT)
    if (!gl) return false
    const ok = !!buildProgram(gl)
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return ok
  } catch {
    return false
  }
}

/**
 * The curtain on a WebGL canvas. Same shape as the 2D painter in ./runner.js.
 * `onRestored` runs when the browser gives a lost context back (driver reset,
 * a phone reclaiming memory), with the canvas blank until the next draw.
 */
export default function createGLPainter(canvas, onRestored) {
  const gl = canvas.getContext('webgl', CONTEXT)
  let at = null
  let w = 0, h = 0
  let palette = null

  function setup() {
    const program = buildProgram(gl)
    if (!program) { at = null; return }
    gl.useProgram(program)
    // One triangle that covers the viewport
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
    const corner = gl.getAttribLocation(program, 'corner')
    gl.enableVertexAttribArray(corner)
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0)
    at = Object.fromEntries(UNIFORMS.map(name => [name, gl.getUniformLocation(program, name)]))
  }
  setup()

  const onLost = (e) => { e.preventDefault(); at = null }
  const onBack = () => { setup(); onRestored?.() }
  canvas.addEventListener('webglcontextlost', onLost)
  canvas.addEventListener('webglcontextrestored', onBack)

  return {
    layout(width, height, nextPalette) { w = width; h = height; palette = nextPalette },
    draw(t, { still }) {
      if (!at) return
      const phase = (rate, offset = 0) => (still ? offset : (t * rate + offset) % TAU)
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.uniform2f(at.size, w, h)
      gl.uniform3f(at.velvet, ...palette.velvet.map(c => c / 255))
      gl.uniform3f(at.sheen, ...palette.sheen.map(c => c / 255))
      // Phases are wrapped here, in double precision: hours in, the shader's
      // floats would no longer resolve them
      gl.uniform2f(at.wavePhase, ...WAVES.map(v => phase(-v.dir * TAU / v.period, v.ph)))
      gl.uniform1f(at.drift, phase(0.00035))
      // Wanders on unrelated cycles (~40 s and ~27 s) so it never retraces
      const wander = (rate, offset = 0) => (still ? 0 : Math.sin(t * rate + offset))
      gl.uniform2f(at.spotAt,
        w * (0.55 + 0.2 * wander(0.00016) + 0.06 * wander(0.00041, 2)),
        h * (0.2 + 0.07 * wander(0.00023, 1.3)))
      gl.uniform1f(at.spotLevel, 0.34 * (1 + wander(0.0019) * 0.02 + wander(0.0133) * 0.01))
      gl.uniform1f(at.ambient, 0.16)
      gl.uniform1f(at.dustTime, still ? 0 : (t % DUST_LOOP_MS) / 1000)
      gl.uniform1f(at.moving, still ? 0 : 1)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    },
    destroy() {
      canvas.removeEventListener('webglcontextlost', onLost)
      canvas.removeEventListener('webglcontextrestored', onBack)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    },
  }
}
