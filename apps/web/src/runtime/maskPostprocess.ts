/**
 * Pós-processamento puro e sem DOM da máscara BiRefNet (compartilhado entre Web Worker e testes).
 * Corrige o carry de arredondamento FP16, preserva áreas claras/baixo contraste via histerese
 * espacial + curva alpha equilibrada e suaviza apenas pixels de transição (zero halo no fundo).
 */

export interface MaskRefinementOptions {
  lowCut: number;
  highCut: number;
  gamma: number;
  hysteresisMinProb: number;
  hysteresisNeighborMin: number;
  hysteresisWeight: number;
  hysteresisRadius: number;
  featherEdges: boolean;
}

export const DEFAULT_MASK_REFINEMENT: MaskRefinementOptions = {
  lowCut: 0.06,
  highCut: 0.7,
  gamma: 0.72,
  hysteresisMinProb: 0.08,
  hysteresisNeighborMin: 0.35,
  hysteresisWeight: 0.92,
  hysteresisRadius: 2,
  featherEdges: true,
};

const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);

/**
 * Converte float32 em bits IEEE 754 float16 propagando corretamente o carry
 * de arredondamento da mantissa para o expoente (evita que ~1.9999 vire 1.0 em vez de 2.0).
 */
export function float32ToFloat16Bits(val: number): number {
  F32_SCRATCH[0] = val;
  const x = U32_SCRATCH[0] ?? 0;

  const sign = (x >>> 16) & 0x8000;
  const rawExp = (x >>> 23) & 0xff;
  const mant = x & 0x007fffff;

  // NaN ou Infinity
  if (rawExp === 0xff) {
    return mant !== 0 ? sign | 0x7e00 : sign | 0x7c00;
  }

  const exp = rawExp - 127 + 15;

  if (exp <= 0) {
    if (exp < -10) return sign;
    const subMant = mant | 0x00800000;
    const shift = 14 - exp;
    const half = 1 << (shift - 1);
    return sign | ((subMant + half) >>> shift);
  }
  if (exp >= 31) {
    return sign | 0x7c00;
  }
  const combined = (exp << 10) + ((mant + 0x00001000) >>> 13);
  return sign | Math.min(0x7c00, combined);
}

export function float16BitsToFloat32(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const mant = bits & 0x03ff;

  if (exp === 0) {
    return mant === 0 ? sign * 0 : sign * Math.pow(2, -14) * (mant / 1024);
  }
  if (exp === 31) {
    return mant === 0 ? sign * Infinity : Number.NaN;
  }
  return sign * Math.pow(2, exp - 15) * (1 + mant / 1024);
}

export function applyAlphaCurve(
  prob: number,
  opts: Pick<MaskRefinementOptions, "lowCut" | "highCut" | "gamma"> = DEFAULT_MASK_REFINEMENT,
): number {
  if (prob <= opts.lowCut) return 0;
  if (prob >= opts.highCut) return 1;
  const norm = (prob - opts.lowCut) / (opts.highCut - opts.lowCut);
  return Math.pow(norm, opts.gamma);
}

function boxMeanSeparable(
  src: Float32Array,
  width: number,
  height: number,
  radius: number,
): Float32Array {
  const hw = width * height;
  const horiz = new Float32Array(hw);
  const out = new Float32Array(hw);

  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      let sum = 0;
      for (let kx = x0; kx <= x1; kx += 1) {
        sum += src[row + kx] ?? 0;
      }
      horiz[row + x] = sum / (x1 - x0 + 1);
    }
  }

  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    const count = y1 - y0 + 1;
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let ky = y0; ky <= y1; ky += 1) {
        sum += horiz[ky * width + x] ?? 0;
      }
      out[row + x] = sum / count;
    }
  }

  return out;
}

function smooth3TapSeparable(src: Float32Array, width: number, height: number): Float32Array {
  const hw = width * height;
  const horiz = new Float32Array(hw);
  const out = new Float32Array(hw);

  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const l = src[row + Math.max(0, x - 1)] ?? 0;
      const c = src[row + x] ?? 0;
      const r = src[row + Math.min(width - 1, x + 1)] ?? 0;
      horiz[row + x] = (l + 2 * c + r) * 0.25;
    }
  }

  for (let y = 0; y < height; y += 1) {
    const yUp = Math.max(0, y - 1) * width;
    const yMid = y * width;
    const yDn = Math.min(height - 1, y + 1) * width;
    for (let x = 0; x < width; x += 1) {
      const u = horiz[yUp + x] ?? 0;
      const c = horiz[yMid + x] ?? 0;
      const d = horiz[yDn + x] ?? 0;
      out[yMid + x] = (u + 2 * c + d) * 0.25;
    }
  }

  return out;
}

/**
 * Refina probabilidades [0, 1] da máscara alpha:
 * 1) Histerese espacial para recuperar regiões claras/baixo contraste cercadas por foreground confiante
 *    (pixels abaixo de `hysteresisMinProb` nunca são promovidos, evitando vazamento para o fundo).
 * 2) Curva alpha equilibrada (lowCut/highCut/gamma).
 * 3) Feathering leve aplicado somente em pixels de transição (0.01 < alpha < 0.99).
 */
export function refineAlphaProbabilities(
  probs: Float32Array,
  width: number,
  height: number,
  options: MaskRefinementOptions = DEFAULT_MASK_REFINEMENT,
): Float32Array {
  const hw = width * height;
  const canFilter = width >= 8 && height >= 8;

  let working = probs;
  if (canFilter && options.hysteresisRadius > 0) {
    const localMean = boxMeanSeparable(probs, width, height, options.hysteresisRadius);
    const boosted = new Float32Array(hw);
    for (let i = 0; i < hw; i += 1) {
      const p = probs[i] ?? 0;
      const mean = localMean[i] ?? 0;
      if (p >= options.hysteresisMinProb && mean >= options.hysteresisNeighborMin) {
        boosted[i] = Math.max(p, mean * options.hysteresisWeight);
      } else {
        boosted[i] = p;
      }
    }
    working = boosted;
  }

  const curved = new Float32Array(hw);
  for (let i = 0; i < hw; i += 1) {
    curved[i] = applyAlphaCurve(working[i] ?? 0, options);
  }

  if (!canFilter || !options.featherEdges) {
    return curved;
  }

  const smoothed = smooth3TapSeparable(curved, width, height);
  const finalAlpha = new Float32Array(hw);
  for (let i = 0; i < hw; i += 1) {
    const c = curved[i] ?? 0;
    if (c <= 0.01) {
      finalAlpha[i] = 0;
    } else if (c >= 0.99) {
      finalAlpha[i] = 1;
    } else {
      finalAlpha[i] = smoothed[i] ?? c;
    }
  }
  return finalAlpha;
}

export interface DecodeAlphaOptions {
  isFp16?: boolean;
  refinement?: Partial<MaskRefinementOptions> | false;
}

export function decodeOutputToAlphaRgba(
  values: ArrayLike<number>,
  width: number,
  height: number,
  options?: DecodeAlphaOptions,
): Uint8ClampedArray {
  const hw = width * height;
  const isFp16 = options?.isFp16 ?? false;
  const rawVals = new Float32Array(hw);
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < hw; i += 1) {
    const v = isFp16 ? float16BitsToFloat32(values[i] ?? 0) : (values[i] ?? 0);
    const safe = Number.isFinite(v) ? v : 0;
    rawVals[i] = safe;
    if (safe < minVal) minVal = safe;
    if (safe > maxVal) maxVal = safe;
  }

  const needsSigmoid = minVal < -0.01 || maxVal > 1.01;
  const probs = new Float32Array(hw);
  for (let i = 0; i < hw; i += 1) {
    const raw = rawVals[i] ?? 0;
    const prob = needsSigmoid ? 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, raw)))) : raw;
    probs[i] = Math.min(1, Math.max(0, prob));
  }

  const alpha =
    options?.refinement === false
      ? probs
      : refineAlphaProbabilities(probs, width, height, {
          ...DEFAULT_MASK_REFINEMENT,
          ...options?.refinement,
        });

  const rgba = new Uint8ClampedArray(hw * 4);
  for (let i = 0; i < hw; i += 1) {
    const off = i * 4;
    rgba[off] = 255;
    rgba[off + 1] = 255;
    rgba[off + 2] = 255;
    rgba[off + 3] = Math.round(Math.min(1, Math.max(0, alpha[i] ?? 0)) * 255);
  }
  return rgba;
}
