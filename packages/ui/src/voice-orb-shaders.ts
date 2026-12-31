// Optimized split-pass WebGL 1.0 shaders for the T3 Pink voice orb and solar corona.
//
// Performance design (targeting low-end mobile GPUs such as Redmi Adreno 610 / Mali-G52):
// 1. Precomputed 128x128 RGBA8 tileable noise texture (GL_LINEAR, GL_REPEAT, 64 KB for L1/L2 fit):
//    - R/G: hardware-bilinear 2D/3D smooth value noise (R = slice z, G = slice z+1)
//    - B/A: two independent seamless 2-octave quintic fBm fields (period 16 + 32; 4-octave fBm in 2 fetches)
// 2. Two-pass split resolution:
//    - Corona renders into a compact premultiplied POT FBO (128x128) on a tight 16-gon (no discard)
//    - Main canvas blits the corona FBO with GL_LINEAR, then draws ONLY the orb core on a tight
//      24-gon disc (~14% of canvas area) using hardware premultiplied SRC-OVER blending.
// 3. Frame-constant math (radius, drift, breathing, palette colors, envelopes) is computed once
//    per frame on CPU and passed as uniforms; fragment math runs at mediump with highp UVs/time.

const INNER_CORONA_WIDTH = 2.2;

export const VOICE_ORB_NOISE_SIZE = 128;
export const VOICE_ORB_NOISE_SLICE_SHIFT_X = 37;
export const VOICE_ORB_NOISE_SLICE_SHIFT_Y = 17;

// Shared unit-disc vertex shader used by Corona FBO, Corona Blit, and Orb Core passes.
// a_unit vertices form a static regular polygon enclosing the unit circle (radius = 1 / cos(PI/N)).
export const ORB_DISC_VERTEX_SHADER = `
attribute vec2 a_unit;

uniform vec4 u_discTransform; // xy = center offset in st-space (driftX, driftY), z = boundRadius, w = invAspect
uniform float u_invTwoRadius; // 1.0 / (2.0 * orbRadius) for orb UVs

varying highp vec2 v_lifted;
varying highp vec2 v_uv;
varying highp vec2 v_orbUv;

void main() {
  highp vec2 lifted = a_unit * u_discTransform.z;
  highp vec2 st = lifted + u_discTransform.xy;
  highp vec2 ndc = vec2(st.x * u_discTransform.w, st.y) * 2.0;
  v_lifted = lifted;
  v_uv = ndc * 0.5 + 0.5;
  v_orbUv = lifted * u_invTwoRadius + 0.5;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

// Trivial hardware-filtered blit of the low-res premultiplied corona FBO onto the main canvas.
export const CORONA_BLIT_FRAGMENT_SHADER = `
precision mediump float;

varying highp vec2 v_uv;
uniform sampler2D u_coronaTex;
uniform float u_coronaOpacity;
uniform highp vec2 u_topFade; // x = fadeStart, y = fadeEnd in v_uv.y (1.0 = canvas top)

void main() {
  float topGuard = 1.0 - smoothstep(u_topFade.x, u_topFade.y, v_uv.y);
  gl_FragColor = texture2D(u_coronaTex, v_uv) * (u_coronaOpacity * topGuard);
}
`;

// Pass 1: Low-resolution solar corona + subtle folded rim shadow (premultiplied RGBA output).
export const CORONA_FRAGMENT_SHADER = `
precision mediump float;

varying highp vec2 v_lifted;

uniform sampler2D u_noiseTex;
uniform vec4 u_coronaGeom;          // x = radius, y = softRimWidth, z = outerLimit, w = breath
uniform highp vec4 u_coronaParams;  // x = energy, y = driftT (unbounded), z = slowDrift.x, w = slowDrift.y
uniform vec3 u_coronaDeep;
uniform vec3 u_coronaMid;
uniform vec4 u_stellarMix;
uniform float u_subdued;

const highp float INV_NOISE_SIZE = 1.0 / 128.0;
const highp float INV_FBM_PERIOD = 1.0 / 16.0;
const highp vec2 SLICE_SHIFT = vec2(37.0, 17.0);
const highp mat2 FBM_ROT = mat2(0.87758256, 0.47942554, -0.47942554, 0.87758256);
const vec3 CORONA_HOT = vec3(1.0, 0.92, 0.97);
const vec2 LIGHT_DIR = vec2(0.42288547, -0.90618314); // normalize(vec2(0.42, -0.90))

// highp + 0.0001 (> fp16 min normal 6.1e-5) prevents FTZ flushing to pow(0.0, y) on mobile GPUs.
highp float safePow(highp float base, highp float exponent) {
  return base <= 0.0001 ? 0.0 : pow(max(base, 0.0001), exponent);
}

// Smooth 3D value noise using 1 hardware-bilinear fetch (R = slice z, G = slice z+1).
// Integer lattice indices wrap mod 128 in highp so multi-hour sessions never lose sub-texel precision.
float texNoise3D(highp vec3 p) {
  highp vec3 ip = floor(p);
  highp vec3 u = fract(p);
  u = u * u * (3.0 - 2.0 * u);
  highp vec2 uv = mod(ip.xy + SLICE_SHIFT * mod(ip.z, 128.0), 128.0) + u.xy;
  vec2 rg = texture2D(u_noiseTex, (uv + 0.5) * INV_NOISE_SIZE).rg;
  return (mix(rg.x, rg.y, u.z) - 0.5) * 2.15;
}

// 4-octave aperiodic fBm in 2 texture fetches from pre-baked seamless period-16 channels.
float fbmCoronaB(highp vec2 x) {
  float v = 0.75 * texture2D(u_noiseTex, fract(x * INV_FBM_PERIOD)).b;
  highp vec2 x2 = FBM_ROT * x * 4.0 + vec2(0.37, 0.71);
  return v + 0.21875 * texture2D(u_noiseTex, fract(x2 * INV_FBM_PERIOD)).b;
}

float fbmCoronaA(highp vec2 x) {
  float v = 0.75 * texture2D(u_noiseTex, fract(x * INV_FBM_PERIOD)).a;
  highp vec2 x2 = FBM_ROT * x * 4.0 + vec2(0.61, 0.29);
  return v + 0.21875 * texture2D(u_noiseTex, fract(x2 * INV_FBM_PERIOD)).a;
}

void main() {
  float radius = u_coronaGeom.x;
  float softRimWidth = u_coronaGeom.y;
  float outerLimit = u_coronaGeom.z;
  float breath = u_coronaGeom.w;

  highp float radialLength = length(v_lifted);
  float dist = radialLength - radius;

  // Coherent early exit inside the fully opaque orb interior and beyond outerLimit.
  float innerLimit = -softRimWidth * ${INNER_CORONA_WIDTH};
  if (dist < innerLimit || radialLength > outerLimit) {
    gl_FragColor = vec4(0.0);
    return;
  }

  float rimOverlap = smoothstep(innerLimit, softRimWidth * 0.35, dist);
  float radialDist = max(dist, 0.0);
  vec2 dir = v_lifted / max(radialLength, 0.0001);
  float energy = u_coronaParams.x;
  highp float driftT = u_coronaParams.y;
  highp vec2 slowDrift = u_coronaParams.zw;

  // Broad spherical fluctuation around the full 360° circumference.
  float lobeA = texNoise3D(vec3(dir * 1.05 + vec2(3.1, -2.4), driftT * 0.28));
  float lobeB = texNoise3D(vec3(dir * 1.95 + vec2(-5.7, 4.9), driftT * 0.42 + 1.7));
  float lobeC = texNoise3D(vec3(dir * 3.15 + vec2(8.4, 2.2), driftT * 0.54 + 4.3));
  float lobeShape = smoothstep(
    0.14,
    0.88,
    clamp(lobeA * 0.56 + lobeB * 0.30 + lobeC * 0.14 + 0.5, 0.0, 1.0)
  );

  highp vec2 broadCoord = v_lifted * 4.1;
  vec2 lightWarp = vec2(
    texNoise3D(vec3(broadCoord * 0.64 + vec2(11.3, 4.7), driftT * 0.52)),
    texNoise3D(vec3(broadCoord * 0.64 + vec2(27.1, 19.4), driftT * 0.52 + 3.1))
  );
  float lightPool = fbmCoronaB(broadCoord + lightWarp * 0.85 + slowDrift);
  float shimmerField = fbmCoronaA(broadCoord * 1.72 - lightWarp * 0.58 - slowDrift * 0.82);
  float outerVeilNoise =
    texNoise3D(vec3(broadCoord * 0.94 + lightWarp * 0.68, driftT * 0.40 + 6.4)) * 0.5 + 0.5;

  float poolMask = smoothstep(0.16, 0.60, lightPool);
  float shimmerMask = smoothstep(0.24, 0.68, shimmerField);
  float veilPatch = smoothstep(0.28, 0.80, outerVeilNoise);

  // 1) Dense, continuous inner solar corona totally surrounding and softening the orb's edge.
  float innerReach =
    mix(0.038 + 0.032 * lobeShape, 0.039 + 0.020 * lobeShape, u_subdued) + breath * 0.011 + energy * 0.024;
  float innerEnvelope = exp(-safePow(radialDist / innerReach, 1.32) * 1.52);
  float innerCorona =
    innerEnvelope * (0.76 + 0.24 * poolMask) * (0.84 + breath * 0.08 + energy * 0.14);

  // 2) Progressive transition outward into irregular, patchy outer light veils.
  float outerReach = mix(
    0.082 + 0.185 * lobeShape + 0.068 * veilPatch + breath * 0.018 + energy * 0.068,
    0.076 + 0.082 * lobeShape + 0.034 * veilPatch + breath * 0.014 + energy * 0.035,
    u_subdued
  );
  float outerRadialFade = exp(-safePow(radialDist / outerReach, 1.24) * 1.58);
  float nearLimbUnity = exp(-radialDist * 16.0);
  float irregularMod = mix(0.08 + 0.92 * poolMask, 0.82 + 0.18 * poolMask, nearLimbUnity);

  float midCorona = outerRadialFade * irregularMod * (0.62 + energy * 0.30);
  float lightPockets =
    exp(-safePow(radialDist / (outerReach * 0.96), 1.36) * 1.52) *
    shimmerMask *
    (0.46 + energy * 0.28);
  float floatingGlow =
    exp(-safePow(radialDist / (outerReach * 1.24), 1.15) * 1.72) *
    veilPatch *
    poolMask *
    (0.38 + energy * 0.22);

  // Subtle soft rim shadow previously rendered on a full-res 2D canvas with shadowBlur.
  float rimShadow = 0.045 * exp(-radialDist * 65.0);

  float edgeGuard = 1.0 - smoothstep(outerLimit - 0.11, outerLimit, radialLength);
  float coronaAlpha = clamp(
    (innerCorona + midCorona + lightPockets + floatingGlow + rimShadow) * edgeGuard * rimOverlap,
    0.0,
    0.95
  );

  // Match inner rim hue to the orb's upper-dark / lower-bright lighting so the edge blurs organically.
  float lightBias = clamp(dot(dir, LIGHT_DIR) * 0.5 + 0.5, 0.0, 1.0);
  vec3 rimMatchedColor = mix(u_coronaDeep, CORONA_HOT, smoothstep(0.18, 0.86, lightBias));
  vec3 outerLightColor = mix(
    mix(u_coronaDeep, u_coronaMid, clamp(lightBias * 0.45 + poolMask * 0.55, 0.0, 1.0)),
    CORONA_HOT,
    clamp(shimmerMask * 0.58 + lightBias * 0.28, 0.0, 1.0) * 0.58
  );
  vec3 coronaColor = mix(outerLightColor, rimMatchedColor, exp(-radialDist * 20.0) * 0.85);

  float altitude = radialDist / max(radius, 0.0001);
  float wind = texNoise3D(vec3(dir * 9.0, driftT * 0.7));
  float strand = texNoise3D(vec3(dir * 24.0 + lightWarp * 0.6, driftT));
  float ray = clamp(
    mix(0.52 + 0.42 * wind + 0.28 * strand, 0.51 + 0.15 * wind + 0.085 * strand, u_subdued),
    0.0,
    1.0
  );
  float reach = altitude / (1.0 + 0.52 * energy * lobeShape);
  float halo = (mix(0.42, 0.47, u_subdued) + ray * ray) *
    exp(-reach * mix(3.7 - ray * 1.8, 4.4 - ray * 1.1, u_subdued));
  float flare = (0.72 + 0.32 * strand + 0.23 * wind) * exp(-reach * 4.2);
  if (altitude < 0.9 && radialLength > 0.0001) {
    float longitude = atan(dir.y, dir.x) * (12.0 / 6.2831853) + lobeB * 0.13;
    float foot = fract(longitude) - 0.5;
    float prominence = 0.68 + 0.32 * fract(mod(floor(longitude), 12.0) * 0.618);
    float height = 0.14 + (0.39 * lobeShape + energy * 0.23) * prominence;
    vec2 loop = vec2(foot / 0.29, (altitude + 0.04) / height);
    float arc = 1.0 - smoothstep(0.0, 0.22, abs(length(loop) - 1.0));
    flare += arc * prominence * smoothstep(0.40, 0.94, lobeShape + 0.28 * lobeC) * (0.32 + energy * 0.52);
  }
  float glow = clamp((u_stellarMix.y * flare * mix(1.0, 0.24, u_subdued) +
                      u_stellarMix.z * halo * mix(1.0, 0.82, u_subdued)) * 1.65, 0.0, 1.0)
               * rimOverlap * edgeGuard;
  float smoke = coronaAlpha * mix(
    mix(u_stellarMix.x, u_stellarMix.w, smoothstep(0.0, 0.55, altitude)),
    mix(0.60, 0.31, smoothstep(0.0, 0.74, altitude)),
    u_subdued
  );
  float limb = exp(-altitude * 5.0);
  vec3 emission = mix(vec3(1.0, 0.055, 0.42), CORONA_HOT, limb * lightBias * 0.84);
  vec3 cloud = mix(coronaColor, emission, 0.45 * limb) * smoke;
  gl_FragColor = vec4(cloud + emission * glow * (1.0 - cloud), smoke + glow * (1.0 - smoke));
}
`;

// Pass 2b: Tightly-bounded orb core shader (premultiplied RGBA, composited over corona via hardware blend).
export const ORB_CORE_FRAGMENT_SHADER = `
precision mediump float;

varying highp vec2 v_lifted;
varying highp vec2 v_orbUv;

uniform sampler2D u_noiseTex;
uniform highp float u_time;
uniform vec4 u_audio;
uniform highp vec4 u_cumulativeAudio;
uniform vec4 u_orbGeom;   // x = radius, y = softRimWidth, z = coreOpacity, w = audioEnergy
uniform vec4 u_orbAnim;
uniform vec4 u_stellarMix;
uniform float u_subdued;
uniform vec3 u_mainColor;
uniform vec3 u_lowColor;
uniform vec3 u_midColor;
uniform vec3 u_highColor;

const highp float INV_NOISE_SIZE = 1.0 / 128.0;
const highp float INV_FBM_PERIOD = 1.0 / 16.0;
const highp vec2 SLICE_SHIFT = vec2(37.0, 17.0);
// mat2(cos(-0.16), -sin(-0.16), sin(-0.16), cos(-0.16))
const highp mat2 GRADIENT_ROT = mat2(0.98722728, 0.15931821, -0.15931821, 0.98722728);
const highp mat2 FBM_ROT = mat2(0.87758256, 0.47942554, -0.47942554, 0.87758256);

// highp + 0.0001 (> fp16 min normal 6.1e-5) prevents FTZ flushing to pow(0.0, y) on mobile GPUs.
highp float safePow(highp float base, highp float exponent) {
  return base <= 0.0001 ? 0.0 : pow(max(base, 0.0001), exponent);
}

vec3 blendLinearBurn(vec3 base, vec3 blend, float opacity) {
  vec3 burned = max(base + blend - vec3(1.0), vec3(0.0));
  return mix(base, burned, opacity);
}

// Smooth 2D value noise (res * res) via 1 hardware-bilinear fetch, wrapped mod 128 in highp.
float texNoise2D(highp vec2 p) {
  highp vec2 ip = floor(p);
  highp vec2 u = fract(p);
  u = u * u * (3.0 - 2.0 * u);
  highp vec2 uv = mod(ip, 128.0) + u;
  float res = texture2D(u_noiseTex, (uv + 0.5) * INV_NOISE_SIZE).r;
  return res * res;
}

// Smooth 3D value noise via 1 hardware-bilinear fetch (R = slice z, G = slice z+1), wrapped mod 128.
float texNoise3D(highp vec3 p) {
  highp vec3 ip = floor(p);
  highp vec3 u = fract(p);
  u = u * u * (3.0 - 2.0 * u);
  highp vec2 uv = mod(ip.xy + SLICE_SHIFT * mod(ip.z, 128.0), 128.0) + u.xy;
  vec2 rg = texture2D(u_noiseTex, (uv + 0.5) * INV_NOISE_SIZE).rg;
  return (mix(rg.x, rg.y, u.z) - 0.5) * 2.15;
}

// 4-octave aperiodic fBm in 2 texture fetches from pre-baked seamless period-16 Channel B.
float fbmFast(highp vec2 x) {
  float v = 0.75 * texture2D(u_noiseTex, fract(x * INV_FBM_PERIOD)).b;
  highp vec2 x2 = FBM_ROT * x * 4.0 + vec2(0.37, 0.71);
  return v + 0.21875 * texture2D(u_noiseTex, fract(x2 * INV_FBM_PERIOD)).b;
}

void main() {
  float radius = u_orbGeom.x;
  float softRimWidth = u_orbGeom.y;
  float coreOpacity = u_orbGeom.z;
  float audioEnergy = u_orbGeom.w;

  highp float radialLength = length(v_lifted);
  float dist = radialLength - radius;
  if (dist >= softRimWidth) {
    gl_FragColor = vec4(0.0);
    return;
  }

  highp float time = u_time * 0.62;
  float overallSoundScale = u_orbAnim.x;
  float microAmp = u_orbAnim.y;

  highp vec2 uv = v_orbUv;
  float noiseX = texNoise3D(vec3(
    uv * 1.15 + vec2(0.0, 74.8572),
    (time + u_cumulativeAudio.x * 0.05 * overallSoundScale) * 0.3
  ));
  float noiseY = texNoise3D(vec3(
    uv * 1.15 + vec2(203.91282, 10.0),
    (time + u_cumulativeAudio.z * 0.05 * overallSoundScale) * 0.3
  ));
  uv += vec2(noiseX * 2.0, noiseY) * 0.19;

  // Uniform branch: completely skipped during standby idle when audioEnergy == 0.
  if (audioEnergy > 0.001) {
    float voiceWarpX = texNoise3D(vec3(
      uv * 3.5 + vec2(0.0, 17.3),
      u_cumulativeAudio.x * 0.085 + u_cumulativeAudio.z * 0.035
    ));
    float voiceWarpY = texNoise3D(vec3(
      uv * 3.9 + vec2(31.7, 0.0),
      u_cumulativeAudio.y * 0.075 + u_cumulativeAudio.w * 0.045
    ));
    uv += vec2(voiceWarpX, voiceWarpY) * audioEnergy * 0.04;
    uv.y += sin(uv.x * 5.4 + u_cumulativeAudio.w * 0.19) * audioEnergy * 0.016;
  }

  // Combined painterly watercolor micro-displacement (1 fetch replaces 4 redundant 3D cnoise calls).
  float painterlyNoise = texNoise3D(vec3(
    uv * 16.0 + vec2(19.3, 47.1),
    time * 0.22 + u_cumulativeAudio.x * 0.02
  ));
  uv += painterlyNoise * microAmp;

  uv.y = 1.0 - uv.y;
  uv = GRADIENT_ROT * (uv - 0.5) + 0.5;
  uv.y -= 0.03;

  highp vec2 stNoise = uv * 1.25;
  // Before any audio, both axes sample exactly the same two noise texels.
  float qx = fbmFast(stNoise * 0.5 + 0.075 * (time + u_cumulativeAudio.w * 0.175 * overallSoundScale));
  vec2 q = vec2(qx);
  if (u_cumulativeAudio.x != 0.0 || u_cumulativeAudio.w != 0.0) {
    q.y = fbmFast(stNoise * 0.5 + 0.075 * (time + u_cumulativeAudio.x * 0.136 * overallSoundScale));
  }
  vec2 r = vec2(
    fbmFast(
      stNoise + q + vec2(0.3, 9.2) + 0.15 * (time + u_cumulativeAudio.y * 0.234 * overallSoundScale)
    ),
    fbmFast(
      stNoise + q + vec2(8.3, 0.8) + 0.126 * (time + u_cumulativeAudio.z * 0.165 * overallSoundScale)
    )
  );
  float f = fbmFast(stNoise + r - q);
  float fullFbm = safePow(((f + 0.6 * f * f + 0.7 * f) + 0.5) * 0.5, 0.55);

  highp vec3 sinOffsets = vec3(
    u_cumulativeAudio.x * 0.15 * overallSoundScale,
    -u_cumulativeAudio.y * 0.5 * overallSoundScale,
    u_cumulativeAudio.z * 1.5 * overallSoundScale
  );

  highp vec2 snUv = uv + vec2((fullFbm - 0.5) * 1.2, 0.025);
  float sn =
    texNoise2D(snUv * 2.0 + vec2(sin(sinOffsets.x * 0.25), time * 0.5 + sinOffsets.x)) * 2.0;
  float sn2 = smoothstep(
    sn - 1.8,
    sn + 1.8,
    ((snUv.y - 0.5) * (5.0 - u_audio.x * 0.05 * overallSoundScale)) + 0.5
  );

  highp vec2 snUvBis = uv + vec2((fullFbm - 0.5) * 0.85, 0.025);
  float snBis =
    texNoise2D(snUvBis * 4.0 + vec2(sin(sinOffsets.y * 0.15) * 2.4 + 293.0, time + sinOffsets.y * 0.5)) *
    2.0;
  float sn2Bis = smoothstep(
    snBis - ((0.9 + u_audio.y * 0.4) * 1.5),
    snBis + ((0.9 + u_audio.y * 0.8) * 1.5),
    ((snUvBis.y - 0.6) * (5.0 - u_audio.y * 0.75)) + 0.5
  );

  highp vec2 snUvThird = uv + vec2((fullFbm - 0.5) * 1.1);
  float snThird =
    texNoise2D(
      snUvThird * 6.0 + vec2(sin(sinOffsets.z * 0.1) * 2.4 + 153.0, time * 1.2 + sinOffsets.z * 0.8)
    ) * 2.0;
  float sn2Third = smoothstep(
    snThird - 1.05,
    snThird + 1.05,
    ((snUvThird.y - 0.9) * 6.0) + 0.5
  );

  sn2 = safePow(sn2, 0.8);
  sn2Bis = safePow(sn2Bis, 0.9);

  vec3 color = blendLinearBurn(u_mainColor, u_lowColor, 1.0 - sn2);
  color = blendLinearBurn(color, mix(u_mainColor, u_midColor, 1.0 - sn2Bis), sn2);
  color = mix(color, mix(u_mainColor, u_highColor, 1.0 - sn2Third), sn2 * sn2Bis);

  // Subtle painterly grain (1 fetch from seamless period-16 Channel A replaces a 5-octave fbm).
  float fineColorNoise =
    0.85 *
    texture2D(
      u_noiseTex,
      fract((uv * 12.0 + vec2(time * 0.13, -time * 0.09) + r * 0.4) * INV_FBM_PERIOD)
    ).a;
  color = mix(
    color,
    u_highColor,
    smoothstep(0.58, 0.9, fineColorNoise) * (0.035 + audioEnergy * 0.025)
  );
  color = mix(
    color,
    u_lowColor,
    (1.0 - smoothstep(0.12, 0.42, fineColorNoise)) * 0.018
  );

  float rim = 0.0;
  if (u_orbAnim.z > 0.0) {
    vec2 p = v_orbUv * 2.0 - 1.0;
    float r2 = dot(p, p);
    float cell = texNoise3D(vec3(p * 3.4 + vec2(noiseX, noiseY), time * 0.56));
    float granule = texNoise3D(vec3(p * 9.0 + cell, time * 0.91));
    float fleck = texNoise3D(vec3(p * 18.0 + granule, time * 1.17));
    float convection = 0.074 * granule + 0.048 * fleck + 0.076 * cell;
    float heat = 0.746 - 0.259 * r2 - 0.123 * p.y + convection * (1.0 + 0.36 * u_orbAnim.w);
    float light = 0.995 - 0.5 * r2 - 0.07 * p.y + 0.054 * noiseX + 0.027 * cell;
    vec3 flare = mix(vec3(0.70, 0.06, 0.38), vec3(1.0, 0.32, 0.57), smoothstep(0.29, 0.61, heat));
    flare = mix(flare, vec3(1.0, 0.98, 0.98), smoothstep(0.56, 1.04, heat));
    vec3 halo = mix(vec3(0.87, 0.12, 0.49), vec3(1.0, 0.98, 0.99), smoothstep(0.41, 0.98, light));
    vec3 stellar = color * u_stellarMix.x + flare * u_stellarMix.y * (1.0 - 0.40 * u_subdued) +
      halo * (u_stellarMix.z + u_stellarMix.y * 0.40 * u_subdued);
    color = mix(color, stellar, u_orbAnim.z);
    rim = (0.65 * cell + 0.56 * granule + 0.37 * fleck) * u_orbAnim.z;
  }
  float fadeStart = max(-${INNER_CORONA_WIDTH}, -0.7 - 0.72 * u_orbAnim.z + rim);
  float edge = smoothstep(fadeStart, 1.0, dist / softRimWidth);
  float coreAlpha = (1.0 - edge) * coreOpacity;
  gl_FragColor = vec4(color * coreAlpha, coreAlpha);
}
`;
