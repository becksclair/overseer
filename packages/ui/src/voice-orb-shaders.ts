// Adapted from the Codex Desktop renderer voice orb shader with a T3 Pink palette.
export const CODEX_VERTEX_SHADER = `
attribute vec2 a_position;
varying vec2 v_uv;

void main() {
  v_uv = (a_position + 1.0) * 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

export const CODEX_FRAGMENT_SHADER = `
precision highp float;

varying vec2 v_uv;

uniform vec2 u_resolution;
uniform float u_time;
uniform float u_micLevel;
uniform float u_outputLevel;
uniform float u_stateListen;
uniform float u_stateThink;
uniform float u_stateSpeak;
uniform vec4 u_audio;
uniform vec4 u_cumulativeAudio;

#define PI 3.141592653589793
#define NUM_OCTAVES 5

float rand(vec2 n) {
  vec2 p = mod(floor(n + 0.5), 289.0);
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float noise(vec2 p) {
  vec2 wrapped = mod(p, 289.0);
  vec2 ip = floor(wrapped);
  vec2 u = fract(wrapped);
  u = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);

  float res = mix(
    mix(rand(ip), rand(ip + vec2(1.0, 0.0)), u.x),
    mix(rand(ip + vec2(0.0, 1.0)), rand(ip + vec2(1.0, 1.0)), u.x),
    u.y
  );
  return res * res;
}

float fbm(vec2 x) {
  float v = 0.0;
  float a = 0.5;
  vec2 shift = vec2(100.0);
  mat2 rot = mat2(cos(0.5), sin(0.5), -sin(0.5), cos(0.5));
  for (int i = 0; i < NUM_OCTAVES; i++) {
    v += a * noise(x);
    x = rot * x * 2.0 + shift;
    a *= 0.5;
  }
  return v;
}

vec3 blendLinearBurn(vec3 base, vec3 blend, float opacity) {
  vec3 burned = max(base + blend - vec3(1.0), vec3(0.0));
  return burned * opacity + base * (1.0 - opacity);
}

float safePow(float base, float exponent) {
  return base <= 0.00001 ? 0.0 : pow(max(base, 0.00001), exponent);
}

vec4 permute(vec4 x) {
  return mod((x * 34.0 + 1.0) * x, 289.0);
}

vec4 taylorInvSqrt(vec4 r) {
  return 1.79284291400159 - 0.85373472095314 * r;
}

vec3 fade(vec3 t) {
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

float cnoise(vec3 point) {
  vec3 wrapped = mod(point, 289.0);
  vec3 cell0 = floor(wrapped);
  vec3 cell1 = mod(cell0 + vec3(1.0), 289.0);
  vec3 offset0 = fract(wrapped);
  vec3 offset1 = offset0 - vec3(1.0);
  vec4 x = vec4(cell0.x, cell1.x, cell0.x, cell1.x);
  vec4 y = vec4(cell0.yy, cell1.yy);
  vec4 z0 = vec4(cell0.z);
  vec4 z1 = vec4(cell1.z);
  vec4 xy = permute(permute(x) + y);
  vec4 xy0 = permute(xy + z0);
  vec4 xy1 = permute(xy + z1);

  vec4 gx0 = xy0 / 7.0;
  vec4 gy0 = fract(floor(gx0) / 7.0) - 0.5;
  gx0 = fract(gx0);
  vec4 gz0 = vec4(0.5) - abs(gx0) - abs(gy0);
  vec4 sz0 = step(gz0, vec4(0.0));
  gx0 -= sz0 * (step(vec4(0.0), gx0) - 0.5);
  gy0 -= sz0 * (step(vec4(0.0), gy0) - 0.5);

  vec4 gx1 = xy1 / 7.0;
  vec4 gy1 = fract(floor(gx1) / 7.0) - 0.5;
  gx1 = fract(gx1);
  vec4 gz1 = vec4(0.5) - abs(gx1) - abs(gy1);
  vec4 sz1 = step(gz1, vec4(0.0));
  gx1 -= sz1 * (step(vec4(0.0), gx1) - 0.5);
  gy1 -= sz1 * (step(vec4(0.0), gy1) - 0.5);

  vec3 g000 = vec3(gx0.x, gy0.x, gz0.x);
  vec3 g100 = vec3(gx0.y, gy0.y, gz0.y);
  vec3 g010 = vec3(gx0.z, gy0.z, gz0.z);
  vec3 g110 = vec3(gx0.w, gy0.w, gz0.w);
  vec3 g001 = vec3(gx1.x, gy1.x, gz1.x);
  vec3 g101 = vec3(gx1.y, gy1.y, gz1.y);
  vec3 g011 = vec3(gx1.z, gy1.z, gz1.z);
  vec3 g111 = vec3(gx1.w, gy1.w, gz1.w);

  vec4 norm0 = taylorInvSqrt(
    vec4(dot(g000, g000), dot(g010, g010), dot(g100, g100), dot(g110, g110))
  );
  g000 *= norm0.x;
  g010 *= norm0.y;
  g100 *= norm0.z;
  g110 *= norm0.w;
  vec4 norm1 = taylorInvSqrt(
    vec4(dot(g001, g001), dot(g011, g011), dot(g101, g101), dot(g111, g111))
  );
  g001 *= norm1.x;
  g011 *= norm1.y;
  g101 *= norm1.z;
  g111 *= norm1.w;

  float n000 = dot(g000, offset0);
  float n100 = dot(g100, vec3(offset1.x, offset0.yz));
  float n010 = dot(g010, vec3(offset0.x, offset1.y, offset0.z));
  float n110 = dot(g110, vec3(offset1.xy, offset0.z));
  float n001 = dot(g001, vec3(offset0.xy, offset1.z));
  float n101 = dot(g101, vec3(offset1.x, offset0.y, offset1.z));
  float n011 = dot(g011, vec3(offset0.x, offset1.yz));
  float n111 = dot(g111, offset1);

  vec3 fadePoint = fade(offset0);
  vec4 noiseZ = mix(
    vec4(n000, n100, n010, n110),
    vec4(n001, n101, n011, n111),
    fadePoint.z
  );
  vec2 noiseYZ = mix(noiseZ.xy, noiseZ.zw, fadePoint.y);
  return 2.2 * mix(noiseYZ.x, noiseYZ.y, fadePoint.x);
}

void main() {
  vec2 st = v_uv - 0.5;
  st.x *= u_resolution.x / u_resolution.y;

  float sound = max(max(u_audio.x, u_audio.y), max(u_audio.z, u_audio.w));
  float stateAmount = max(u_stateListen, max(u_stateThink, u_stateSpeak));
  float thinking = u_stateThink;
  float audioEnergy = smoothstep(0.08, 0.72, max(sound, u_micLevel));
  float outputEnergy = smoothstep(0.04, 0.46, u_outputLevel);
  float breath = sin(u_time * PI * 0.34) * 0.5 + 0.5;
  float entry = smoothstep(0.0, 0.9, stateAmount);
  float maxDrawableRadius =
    min(0.36, min(0.5, 0.5 * u_resolution.x / u_resolution.y) - 0.16) / 1.75;
  float baseRadius = mix(maxDrawableRadius * 0.88, maxDrawableRadius * 0.94, thinking);
  float radius = baseRadius * mix(0.82, 1.0, entry);
  float outputExpansion = outputEnergy * maxDrawableRadius * 0.12;
  float restingBreath =
    (1.0 - thinking) *
    (1.0 - outputEnergy) *
    breath *
    maxDrawableRadius *
    0.028;
  radius = min(maxDrawableRadius, radius + outputExpansion + restingBreath);

  float horizontalDrift = sin(u_time * 0.43) * 0.0028 / 1.75;
  float verticalDrift = sin(u_time * 0.36 + 1.7) * 0.0035 / 1.75;
  vec2 lifted = st - vec2(horizontalDrift, verticalDrift);
  float radialLength = length(lifted);
  float outerLimit = min(0.495, 0.495 * u_resolution.x / u_resolution.y);
  if (radialLength > outerLimit) {
    discard;
  }
  float dist = radialLength - radius;
  float edgeWidth = max(1.25 / min(u_resolution.x, u_resolution.y), 0.001);
  // Soft atmospheric rim so the orb melts seamlessly into the dense inner corona like a star.
  float softRimWidth = max(edgeWidth * 2.5, 0.014);
  float edge = 1.0 - smoothstep(-softRimWidth * 0.7, softRimWidth, dist);

  vec3 mainColor = mix(vec3(1.0, 0.945, 0.98), vec3(1.0, 0.975, 0.992), u_micLevel);
  vec3 lowColor = mix(vec3(0.76, 0.14, 0.48), vec3(0.56, 0.19, 0.66), thinking * 0.72);
  vec3 midColor = mix(vec3(0.97, 0.54, 0.78), vec3(1.0, 0.84, 0.94), u_micLevel);
  vec3 highColor = vec3(1.0, 0.975, 0.992);

  float time = u_time * 0.62;
  float overallSoundScale = 1.0 + audioEnergy * 0.22;

  vec3 orbColor = mainColor;
  if (edge > 0.001) {
    vec2 uv = lifted / (2.0 * radius) + 0.5;
    float noiseX = cnoise(vec3(
      uv + vec2(0.0, 74.8572),
      (time + u_cumulativeAudio.x * 0.05 * overallSoundScale) * 0.3
    ));
    float noiseY = cnoise(vec3(
      uv + vec2(203.91282, 10.0),
      (time + u_cumulativeAudio.z * 0.05 * overallSoundScale) * 0.3
    ));
    uv += vec2(noiseX * 2.0, noiseY) * 0.19;
    float voiceWarpX = cnoise(vec3(
      uv * 3.1 + vec2(0.0, 17.3),
      u_cumulativeAudio.x * 0.085 + u_cumulativeAudio.z * 0.035
    ));
    float voiceWarpY = cnoise(vec3(
      uv * 3.4 + vec2(31.7, 0.0),
      u_cumulativeAudio.y * 0.075 + u_cumulativeAudio.w * 0.045
    ));
    uv += vec2(voiceWarpX, voiceWarpY) * audioEnergy * 0.04;
    uv.y +=
      sin(uv.x * 5.4 + u_cumulativeAudio.w * 0.19) *
      audioEnergy *
      0.016;
    float watercolorNoise =
      cnoise(vec3(uv * 16.0 + vec2(344.91282, 0.0), time * 0.28)) +
      cnoise(vec3(uv * 34.0 + vec2(723.937, 0.0), time * 0.36)) * 0.45;
    uv += watercolorNoise * 0.0035;
    float textureNoiseA = cnoise(
      vec3(uv * 11.0 + vec2(19.3, 47.1), time * 0.14 + u_cumulativeAudio.x * 0.02)
    );
    float textureNoiseB = cnoise(
      vec3(vec2(1.0 - uv.x, uv.y) * 21.0 + vec2(83.7, 12.4), -time * 0.18 + u_cumulativeAudio.z * 0.016)
    );
    float textureDisplacement = mix(
      textureNoiseA,
      textureNoiseB,
      sin(time + u_cumulativeAudio.w * 0.12) * 0.5 + 0.5
    );
    uv += textureDisplacement * (0.0038 + audioEnergy * 0.0022);
    uv.y = 1.0 - uv.y;
    vec2 rotatedUv = uv - 0.5;
    float gradientAngle = -0.16;
    uv = mat2(
      cos(gradientAngle), -sin(gradientAngle),
      sin(gradientAngle), cos(gradientAngle)
    ) * rotatedUv + 0.5;
    uv.y -= 0.03;

    vec2 stNoise = uv * 1.25;
    vec2 q = vec2(0.0);
    q.x = fbm(
      stNoise * 0.5 +
      0.075 * (time + u_cumulativeAudio.w * 0.175 * overallSoundScale)
    );
    q.y = fbm(
      stNoise * 0.5 +
      0.075 * (time + u_cumulativeAudio.x * 0.136 * overallSoundScale)
    );
    vec2 r = vec2(
      fbm(
        stNoise +
        q +
        vec2(0.3, 9.2) +
        0.15 * (time + u_cumulativeAudio.y * 0.234 * overallSoundScale)
      ),
      fbm(
        stNoise +
        q +
        vec2(8.3, 0.8) +
        0.126 * (time + u_cumulativeAudio.z * 0.165 * overallSoundScale)
      )
    );
    float f = fbm(stNoise + r - q);
    float fullFbm = safePow(((f + 0.6 * f * f + 0.7 * f) + 0.5) * 0.5, 0.55);

    vec3 sinOffsets = vec3(
      u_cumulativeAudio.x * 0.15 * overallSoundScale,
      -u_cumulativeAudio.y * 0.5 * overallSoundScale,
      u_cumulativeAudio.z * 1.5 * overallSoundScale
    );

    vec2 snUv = uv + vec2((fullFbm - 0.5) * 1.2, 0.025);
    float sn = noise(snUv * 2.0 + vec2(sin(sinOffsets.x * 0.25), time * 0.5 + sinOffsets.x)) * 2.0;
    float sn2 = smoothstep(
      sn - 1.8,
      sn + 1.8,
      ((snUv.y - 0.5) * (5.0 - u_audio.x * 0.05 * overallSoundScale)) + 0.5
    );

    vec2 snUvBis = uv + vec2((fullFbm - 0.5) * 0.85, 0.025);
    float snBis = noise(snUvBis * 4.0 + vec2(sin(sinOffsets.y * 0.15) * 2.4 + 293.0, time + sinOffsets.y * 0.5)) * 2.0;
    float sn2Bis = smoothstep(
      snBis - ((0.9 + u_audio.y * 0.4) * 1.5),
      snBis + ((0.9 + u_audio.y * 0.8) * 1.5),
      ((snUvBis.y - 0.6) * (5.0 - u_audio.y * 0.75)) + 0.5
    );

    vec2 snUvThird = uv + vec2((fullFbm - 0.5) * 1.1);
    float snThird = noise(snUvThird * 6.0 + vec2(sin(sinOffsets.z * 0.1) * 2.4 + 153.0, time * 1.2 + sinOffsets.z * 0.8)) * 2.0;
    float sn2Third = smoothstep(
      snThird - 1.05,
      snThird + 1.05,
      ((snUvThird.y - 0.9) * 6.0) + 0.5
    );

    sn2 = safePow(sn2, 0.8);
    sn2Bis = safePow(sn2Bis, 0.9);

    vec3 color = blendLinearBurn(mainColor, lowColor, 1.0 - sn2);
    color = blendLinearBurn(color, mix(mainColor, midColor, 1.0 - sn2Bis), sn2);
    color = mix(color, mix(mainColor, highColor, 1.0 - sn2Third), sn2 * sn2Bis);
    float fineColorNoise = fbm(
      uv * 12.0 + vec2(time * 0.13, -time * 0.09) + r * 0.4
    );
    color = mix(
      color,
      highColor,
      smoothstep(0.58, 0.9, fineColorNoise) * (0.035 + audioEnergy * 0.025)
    );
    color = mix(
      color,
      lowColor,
      (1.0 - smoothstep(0.12, 0.42, fineColorNoise)) * 0.018
    );
    orbColor = color;
  }

  float coreAlpha = edge * smoothstep(0.0, 0.18, stateAmount + 0.3);

  float coronaAlpha = 0.0;
  vec3 coronaColor = midColor;
  float rimOverlap = smoothstep(-softRimWidth * 2.2, softRimWidth * 0.35, dist);
  if (rimOverlap > 0.001) {
    float radialDist = max(dist, 0.0);
    vec2 dir = lifted / max(radialLength, 0.0001);
    float energy = clamp(audioEnergy * 0.72 + outputEnergy * 0.65 + stateAmount * 0.14, 0.0, 1.0);
    float driftT = u_time * 0.44 + u_cumulativeAudio.x * 0.024;

    // Broad spherical fluctuation around the full 360° circumference (no cardinal emitter gaps).
    float lobeA = cnoise(vec3(dir * 0.88 + vec2(3.1, -2.4), driftT * 0.28));
    float lobeB = cnoise(vec3(dir * 1.65 + vec2(-5.7, 4.9), driftT * 0.42 + 1.7));
    float lobeC = cnoise(vec3(dir * 2.75 + vec2(8.4, 2.2), driftT * 0.54 + 4.3));
    float lobeShape = smoothstep(
      0.14,
      0.88,
      clamp(lobeA * 0.56 + lobeB * 0.30 + lobeC * 0.14 + 0.5, 0.0, 1.0)
    );

    vec2 broadCoord = lifted * 4.1;
    vec2 lightWarp = vec2(
      cnoise(vec3(broadCoord * 0.56 + vec2(11.3, 4.7), driftT * 0.52)),
      cnoise(vec3(broadCoord * 0.56 + vec2(27.1, 19.4), driftT * 0.52 + 3.1))
    );
    vec2 slowDrift = vec2(sin(driftT * 0.48), cos(driftT * 0.37)) * 0.72;
    float lightPool = fbm(broadCoord + lightWarp * 0.85 + slowDrift);
    float shimmerField = fbm(broadCoord * 1.72 - lightWarp * 0.58 - slowDrift * 0.82);
    float outerVeilNoise =
      cnoise(vec3(broadCoord * 0.82 + lightWarp * 0.68, driftT * 0.40 + 6.4)) * 0.5 + 0.5;

    float poolMask = smoothstep(0.16, 0.60, lightPool);
    float shimmerMask = smoothstep(0.24, 0.68, shimmerField);
    float veilPatch = smoothstep(0.28, 0.80, outerVeilNoise);

    // 1) Dense, continuous inner solar corona totally surrounding and softening the orb's edge.
    float innerReach = 0.038 + 0.032 * lobeShape + breath * 0.011 + energy * 0.024;
    float innerEnvelope = exp(-safePow(radialDist / innerReach, 1.32) * 1.52);
    float innerCorona =
      innerEnvelope * (0.76 + 0.24 * poolMask) * (0.84 + breath * 0.08 + energy * 0.14);

    // 2) Progressive transition outward: continuity near the limb dissolves into irregular, patchy outer light veils.
    float outerReach =
      0.082 + 0.185 * lobeShape + 0.068 * veilPatch + breath * 0.018 + energy * 0.068;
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

    float edgeGuard = 1.0 - smoothstep(outerLimit - 0.11, outerLimit, radialLength);
    coronaAlpha = clamp(
      (innerCorona + midCorona + lightPockets + floatingGlow) * edgeGuard * rimOverlap,
      0.0,
      0.95
    );

    // Match inner rim hue to the orb's upper-dark / lower-bright lighting so the edge blurs organically.
    float lightBias = clamp(dot(dir, normalize(vec2(0.42, -0.90))) * 0.5 + 0.5, 0.0, 1.0);
    vec3 coronaDeep = mix(vec3(0.77, 0.14, 0.49), vec3(0.56, 0.21, 0.74), thinking * 0.72);
    vec3 coronaMid = mix(vec3(0.98, 0.52, 0.79), vec3(0.80, 0.54, 0.95), thinking * 0.45);
    vec3 coronaHot = vec3(1.0, 0.92, 0.97);

    vec3 rimMatchedColor = mix(coronaDeep, coronaHot, smoothstep(0.18, 0.86, lightBias));
    vec3 outerLightColor = mix(
      mix(coronaDeep, coronaMid, clamp(lightBias * 0.45 + poolMask * 0.55, 0.0, 1.0)),
      coronaHot,
      clamp(shimmerMask * 0.58 + lightBias * 0.28, 0.0, 1.0) * 0.58
    );
    coronaColor = mix(outerLightColor, rimMatchedColor, exp(-radialDist * 20.0) * 0.85);
  }

  float outAlpha = clamp(coreAlpha + coronaAlpha * (1.0 - coreAlpha), 0.0, 1.0);
  vec3 outColor =
    (orbColor * coreAlpha + coronaColor * coronaAlpha * (1.0 - coreAlpha)) / max(outAlpha, 0.0001);
  gl_FragColor = vec4(outColor, outAlpha);
}
`;
