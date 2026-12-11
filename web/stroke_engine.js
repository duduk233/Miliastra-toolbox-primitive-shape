/* 浏览器本地笔触式拟合。按剩余误差选点，沿颜色边界测量笔宽和长度，用相同的
 * 抗锯齿覆盖率评估候选、落笔与最后调色。输入是直通 RGBA，输出是底到顶的普通椭圆。
 * angle 是图像坐标（y 向下）中 rx 轴的角度。local_fit 负责换算编辑器坐标。 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  root.StrokeEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DEFAULTS = {
    seed: 1,
    seedTrials: 12,              // 每轮最多新增多少个误差加权的落笔点
    refineRounds: 5,
    polishRounds: 2,             // 成图后每笔再精修的轮数，0 只做最终调色
    refineMinRadius: 0.5,        // 允许在单个像素内画点
    colorStop: 22,               // 沿射线测量颜色相近区域时的 RGB 容差
    maxConsecutiveFails: 32,
    keepError: 0.5,              // 每单位平方覆盖率至少消掉的平方误差
    minAlpha: 1 / 255,
    alphaSlack: 16,              // 单位为 8 位 alpha，限制多笔叠加在半透明处的总超量
    spillShare: 0,               // 完全透明区内的新增 alpha 代价 / 该笔收益
    softStrokes: true,           // 不透明输入也允许半透明笔触（目标仍合成到白底）
  };
  // 以中灰底 RGB 加 3/4 倍 alpha 平方差计分，恰等于黑、白底 RGB 平方误差的平均。
  const MID = 127.5;
  const ALPHA_WEIGHT = 0.75;
  const TILE = 16;
  const MAX_CANDIDATES = 48;
  // 横向连续 16 像素的最小二乘统计量：权重、画布 RGB、残差 RGB、二次项、一次项、alpha 上限、空白权重。
  const BLOCK_STRIDE = 11;

  function clamp(value, low, high) {
    return Math.max(low, Math.min(high, value));
  }

  function round4(value) {
    return Math.round(value * 10000) / 10000;
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function radiusFor(sigma) {
    if (!(sigma >= 0.35)) return 0;
    return Math.max(1, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2));
  }

  // 三遍可分离盒式模糊。纵向滑窗按行更新所有列，让读写都沿连续地址进行。
  function smooth(src, W, H, C, radius, scratch, out) {
    const stride = W * C;
    const sums = new Float64Array(stride);
    const scale = 1 / (2 * radius + 1);
    for (let pass = 0; pass < 3; pass++) {
      const input = pass === 0 ? src : out;
      for (let y = 0; y < H; y++) {
        const row = y * W;
        for (let c = 0; c < C; c++) {
          let sum = 0;
          for (let k = -radius; k <= radius; k++) sum += input[(row + clamp(k, 0, W - 1)) * C + c];
          for (let x = 0; x < W; x++) {
            scratch[(row + x) * C + c] = sum * scale;
            sum += input[(row + Math.min(x + radius + 1, W - 1)) * C + c] -
              input[(row + Math.max(x - radius, 0)) * C + c];
          }
        }
      }
      sums.fill(0);
      for (let k = -radius; k <= radius; k++) {
        const row = clamp(k, 0, H - 1) * stride;
        for (let i = 0; i < stride; i++) sums[i] += scratch[row + i];
      }
      for (let y = 0; y < H; y++) {
        const add = Math.min(y + radius + 1, H - 1) * stride;
        const remove = Math.max(y - radius, 0) * stride;
        const row = y * stride;
        for (let i = 0; i < stride; i++) {
          out[row + i] = sums[i] * scale;
          sums[i] += scratch[add + i] - scratch[remove + i];
        }
      }
    }
    return out;
  }

  function buildDirections(s) {
    const { W, H, N, C } = s;
    // 画布和残差等方向场算好后再初始化，先借用它们做两次模糊的工作区。
    const scratch = s.diff;
    const blurred = smooth(s.target, W, H, C, 1, scratch, s.canvas);
    const tensor = new Float32Array(N * 3);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const left = (y * W + Math.max(0, x - 1)) * C;
        const right = (y * W + Math.min(W - 1, x + 1)) * C;
        const top = (Math.max(0, y - 1) * W + x) * C;
        const bottom = (Math.min(H - 1, y + 1) * W + x) * C;
        const j = (y * W + x) * 3;
        let xx = 0, yy = 0, xy = 0;
        for (let c = 0; c < C; c++) {
          const dx = blurred[right + c] - blurred[left + c];
          const dy = blurred[bottom + c] - blurred[top + c];
          xx += dx * dx;
          yy += dy * dy;
          xy += dx * dy;
        }
        tensor[j] = xx;
        tensor[j + 1] = yy;
        tensor[j + 2] = xy;
      }
    }
    // 横向结果已在 scratch 中，纵向可以直接覆盖原张量。
    const field = smooth(tensor, W, H, 3, 2, scratch, tensor);
    const angle = new Float32Array(N);
    for (let p = 0; p < N; p++) {
      const xx = field[3 * p], yy = field[3 * p + 1], xy = field[3 * p + 2];
      // 张量给出梯度倍角。取半角并转 90° 得到切向；平坦区用种子随机选方向。
      angle[p] = Math.hypot(xx - yy, 2 * xy) > 0.12 * (xx + yy)
        ? 0.5 * Math.atan2(2 * xy, xx - yy) + Math.PI / 2 : NaN;
    }
    return angle;
  }

  function create(options) {
    const opt = Object.assign({}, DEFAULTS, options.params);
    const W = Math.max(1, options.width | 0);
    const H = Math.max(1, options.height | 0);
    const N = W * H;
    const transparent = Boolean(options.transparent);
    // 不透明输入默认也解 alpha：目标不变（仍合成到白底），只是笔触可以是半透明的，
    // 用来表达低对比度过渡。alpha 通道本身不计入误差。
    const soft = !transparent && opt.softStrokes !== false;
    const alphaMode = transparent || soft;
    const C = alphaMode ? 4 : 3;
    const tileCols = Math.ceil(W / TILE);
    const tileCount = tileCols * Math.ceil(H / TILE);
    const s = {
      W, H, N, C, opt, transparent, tileCols, alphaMode,
      alphaWeight: transparent ? ALPHA_WEIGHT : 0,
      above: null, candidates: [],
      rnd: mulberry32(options.seed ?? opt.seed),
      total: Math.max(1, options.numPrimitives | 0),
      maskThreshold: options.maskThreshold ?? 127,
      target: new Float32Array(N * C),
      canvas: new Float32Array(N * C),
      diff: new Float32Array(N * C),
      origAlpha: new Uint8Array(N),
      pixelError: new Float32Array(N),
      tileErrors: new Float64Array(tileCount),
      tileCDF: new Float64Array(tileCount),
      spans: new Int32Array(H * 3),
      coverage: new Float32Array(N),
      // 最后一个槽只用作部分覆盖段的临时空间。
      blocks: new Float64Array(BLOCK_STRIDE * (1 + Math.ceil(N / TILE))),
      rowLimits: new Float64Array(8),
      meanDiff: new Float64Array(3),
      meanCanvas: new Float64Array(3),
      shapes: [], kept: 0, attempts: 0, fails: 0, sumSq: 0, finished: false,
    };
    const base = transparent ? MID : 255;
    for (let p = 0; p < N; p++) {
      // 软笔触仍将 RGB 合成到白底，只有 alpha 目标固定为 255。
      const opacity = options.data[4 * p + 3];
      s.origAlpha[p] = soft ? 255 : opacity;
      for (let c = 0; c < 3; c++) {
        s.target[p * C + c] = base + (options.data[4 * p + c] - base) * (opacity / 255);
      }
      if (alphaMode) s.target[p * C + 3] = s.origAlpha[p];
    }
    s.directions = buildDirections(s);
    clearCanvas(s);
    refreshResidual(s);
    updateTiles(s, 0, 0, W, H);
    return s;
  }

  function clearCanvas(s) {
    s.canvas.fill(s.transparent ? MID : 255);
    if (s.alphaMode) {
      for (let i = 3; i < s.canvas.length; i += 4) s.canvas[i] = 0;
    }
    s.blocks.fill(NaN);
  }

  function refreshResidual(s) {
    let sum = 0;
    for (let p = 0; p < s.N; p++) {
      for (let c = 0; c < s.C; c++) {
        const i = p * s.C + c;
        s.diff[i] = s.target[i] - s.canvas[i];
        sum += (c === 3 ? s.alphaWeight : 1) * s.diff[i] * s.diff[i];
      }
    }
    s.sumSq = sum;
  }

  // 四条亚像素扫描线各自求精确的水平覆盖长度，交集中的整像素直接填 1。
  function rasterizeStamp(s, st) {
    const { W, H, spans, coverage, rowLimits } = s;
    const cos = Math.cos(st.angle), sin = Math.sin(st.angle);
    const by = Math.hypot(st.rx * sin, st.ry * cos);
    const y0 = Math.max(0, Math.floor(st.cy - by));
    const y1 = Math.min(H - 1, Math.ceil(st.cy + by) - 1);
    const irx = 1 / (st.rx * st.rx), iry = 1 / (st.ry * st.ry);
    const aa = cos * cos * irx + sin * sin * iry;
    const slope = sin * cos * (iry - irx) / aa;
    const reciprocalY = 1 / (by * by);
    let rows = 0;
    for (let y = y0; y <= y1; y++) {
      let minL = Infinity, maxR = -Infinity, maxL = -Infinity, minR = Infinity;
      for (let j = 0; j < 4; j++) {
        const dy = y + (j + 0.5) / 4 - st.cy;
        const extent = 1 - dy * dy * reciprocalY;
        if (extent <= 0) {
          rowLimits[j * 2] = rowLimits[j * 2 + 1] = 0;
          minR = -Infinity;
          continue;
        }
        const hw = Math.sqrt(extent / aa), center = st.cx + slope * dy;
        const l = center - hw, r = center + hw;
        rowLimits[j * 2] = l;
        rowLimits[j * 2 + 1] = r;
        minL = Math.min(minL, l);
        maxL = Math.max(maxL, l);
        minR = Math.min(minR, r);
        maxR = Math.max(maxR, r);
      }
      const xa = Math.max(0, Math.floor(minL)), xb = Math.min(W - 1, Math.ceil(maxR) - 1);
      if (xa > xb) continue;
      const fullStart = Math.max(xa, Math.ceil(maxL)), fullEnd = Math.min(xb, Math.floor(minR) - 1);
      const row = y * W;
      for (let x = xa; x <= xb; x++) {
        if (x === fullStart && fullEnd >= x) {
          coverage.fill(1, row + x, row + fullEnd + 1);
          x = fullEnd;
        } else {
          let sum = 0;
          for (let j = 0; j < 8; j += 2) sum += Math.max(0, Math.min(x + 1, rowLimits[j + 1]) - Math.max(x, rowLimits[j]));
          coverage[row + x] = sum / 4;
        }
      }
      spans[rows * 3] = y;
      spans[rows * 3 + 1] = xa;
      spans[rows * 3 + 2] = xb;
      rows++;
    }
    return rows;
  }

  // 给定 alpha 时，最优源色为 meanCanvas + meanDiff / alpha。某通道达到 0 或
  // 255 后，剩下的是一维凸分段二次函数。二分区间小于半个 alpha 量化级。
  function fitOpacity(meanCanvas, meanDiff, curvature, linear, weight, cap) {
    if (curvature < 1e-8) return cap;
    let low = clamp(linear / curvature, 0, cap);
    let high = low;
    for (let c = 0; c < 3; c++) {
      const slope = meanDiff[c] > 0 ? 255 - meanCanvas[c] : -meanCanvas[c];
      if (slope !== 0) high = Math.max(high, Math.min(cap, meanDiff[c] / slope));
    }
    while (high - low > 0.25 / 255) {
      const a = (low + high) / 2;
      let derivative = a * curvature - linear;
      for (let c = 0; c < 3; c++) {
        const ideal = meanDiff[c] + a * meanCanvas[c];
        if (ideal < 0) derivative += weight * ideal * meanCanvas[c];
        else if (ideal > 255 * a) derivative += weight * (255 * a - ideal) * (255 - meanCanvas[c]);
      }
      if (derivative < 0) low = a;
      else high = a;
    }
    return (low + high) / 2;
  }

  function invalidateBlocks(s, start, end) {
    for (let b = Math.floor(start / TILE); b <= Math.floor(end / TILE); b++) {
      s.blocks[b * BLOCK_STRIDE] = NaN;
    }
  }

  // 把一段像素对 source-over 最小二乘的贡献写入指定槽。成图精修时，画布只含
  // 当前笔以下的图层，diff 是从成图中移除当前笔后的残差，覆盖率要乘上层透射率。
  function sumBlock(s, start, end, b) {
    const { blocks, canvas, diff, C, opt, coverage, above } = s;
    let cr = 0, cg = 0, cb = 0, dr = 0, dg = 0, db = 0;
    let weight = 0, curvature = 0, linear = 0, cap = 1, emptyWeight = 0;
    for (let p = start; p < end; p++) {
      const u = coverage[p] * (above ? visibility(above, p) : 1);
      if (u === 0) continue;
      const u2 = u * u, i = p * C;
      weight += u2;
      if (s.transparent) {
        const targetAlpha = s.origAlpha[p], remaining = u * (255 - canvas[i + 3]);
        if (targetAlpha === 0) {
          if (opt.spillShare === 0) {
            // 抗锯齿边缘单笔不足一级时，也要约束多笔叠加后的总量。
            if (coverage[p] > 1 / 255) return false;
            if (remaining > 0) cap = Math.min(cap, (diff[i + 3] + 1) / remaining);
          } else if (coverage[p] > 1 / 255) emptyWeight += u2;
        } else if (targetAlpha < 255 && remaining > 0) {
          cap = Math.min(cap, (diff[i + 3] + opt.alphaSlack) / remaining);
        }
        if (cap < opt.minAlpha) return false;
        curvature += s.alphaWeight * remaining * remaining;
        linear += s.alphaWeight * remaining * diff[i + 3];
      }
      const r = canvas[i], g = canvas[i + 1], blue = canvas[i + 2];
      const rd = diff[i], gd = diff[i + 1], bd = diff[i + 2];
      cr += u2 * r;
      cg += u2 * g;
      cb += u2 * blue;
      dr += u * rd;
      dg += u * gd;
      db += u * bd;
      curvature += u2 * (r * r + g * g + blue * blue);
      linear -= u * (r * rd + g * gd + blue * bd);
    }
    blocks[b] = weight;
    blocks[b + 1] = cr;
    blocks[b + 2] = cg;
    blocks[b + 3] = cb;
    blocks[b + 4] = dr;
    blocks[b + 5] = dg;
    blocks[b + 6] = db;
    blocks[b + 7] = curvature;
    blocks[b + 8] = linear;
    blocks[b + 9] = cap;
    blocks[b + 10] = emptyWeight;
    return true;
  }

  function applyStamp(s, st, commit) {
    const { W, spans, coverage, meanCanvas, meanDiff, opt, blocks } = s;
    const rows = rasterizeStamp(s, st);
    // 椭圆在每条扫描线上都是连续区间，两端全覆盖就能复用整段统计量。
    // 边缘像素仍按四条扫描线的实际覆盖率逐个计算。
    let cr = 0, cg = 0, cb = 0, dr = 0, dg = 0, db = 0;
    let weight = 0, curvature = 0, linear = 0, cap = 1, emptyWeight = 0;
    for (let k = 0; k < rows; k++) {
      const row = spans[3 * k] * W;
      const end = row + spans[3 * k + 2] + 1;
      for (let p = row + spans[3 * k + 1]; p < end;) {
        const next = end - p < TILE ? end : p + TILE - p % TILE;
        const full = next - p === TILE && coverage[p] === 1 && coverage[next - 1] === 1;
        const b = full ? (p / TILE) * BLOCK_STRIDE : blocks.length - BLOCK_STRIDE;
        if ((!full || Number.isNaN(blocks[b])) && !sumBlock(s, p, next, b)) return 0;
        weight += blocks[b];
        cr += blocks[b + 1];
        cg += blocks[b + 2];
        cb += blocks[b + 3];
        dr += blocks[b + 4];
        dg += blocks[b + 5];
        db += blocks[b + 6];
        curvature += blocks[b + 7];
        linear += blocks[b + 8];
        cap = Math.min(cap, blocks[b + 9]);
        emptyWeight += blocks[b + 10];
        p = next;
      }
    }
    if (weight === 0 || cap < opt.minAlpha) return 0;
    meanCanvas[0] = cr / weight;
    meanCanvas[1] = cg / weight;
    meanCanvas[2] = cb / weight;
    meanDiff[0] = dr / weight;
    meanDiff[1] = dg / weight;
    meanDiff[2] = db / weight;
    for (let c = 0; c < 3; c++) {
      curvature -= weight * meanCanvas[c] * meanCanvas[c];
      linear += weight * meanCanvas[c] * meanDiff[c];
    }
    let alpha = 1;
    if (s.alphaMode) {
      cap = Math.floor(cap * 255 + 1e-8) / 255;
      alpha = Math.round(fitOpacity(meanCanvas, meanDiff, curvature, linear, weight, cap) * 255) / 255;
      if (alpha <= 0 || alpha < opt.minAlpha) return 0;
    }
    let gain = 2 * alpha * linear - alpha * alpha * curvature;
    const color = commit ? [0, 0, 0] : null;
    for (let c = 0; c < 3; c++) {
      const channel = clamp(Math.round(meanCanvas[c] + meanDiff[c] / alpha), 0, 255);
      const delta = alpha * (channel - meanCanvas[c]);
      gain += weight * delta * (2 * meanDiff[c] - delta);
      if (commit) color[c] = channel;
    }
    if (gain <= weight * opt.keepError || emptyWeight * (255 * alpha) ** 2 > gain * opt.spillShare) return 0;
    if (commit) {
      st.color = color;
      st.alpha = alpha;
      paintStamp(s, st, rows);
      if (!s.above) s.sumSq -= gain;
    }
    return gain;
  }

  function paintStamp(s, st, rows) {
    const { W, C, canvas, diff, spans, coverage, above } = s;
    let x0 = W, x1 = 0;
    for (let k = 0; k < rows; k++) {
      const row = spans[3 * k] * W, xa = spans[3 * k + 1], xb = spans[3 * k + 2];
      invalidateBlocks(s, row + xa, row + xb);
      x0 = Math.min(x0, xa);
      x1 = Math.max(x1, xb + 1);
      for (let p = row + xa; p <= row + xb; p++) {
        const a = coverage[p] * st.alpha;
        const visible = above ? visibility(above, p) : 1;
        for (let c = 0; c < C; c++) {
          const i = p * C + c, source = c === 3 ? 255 : st.color[c];
          const change = a * (source - canvas[i]);
          canvas[i] += change;
          diff[i] = above ? diff[i] - change * visible : s.target[i] - canvas[i];
        }
      }
    }
    if (!above) updateTiles(s, x0, spans[0], x1, spans[(rows - 1) * 3] + 1);
  }

  // 每块缓存剩余误差。落一笔后，只刷新其围盒碰到的块。
  function updateTiles(s, x0, y0, x1, y1) {
    for (let ty = Math.floor(y0 / TILE); ty < Math.ceil(y1 / TILE); ty++) {
      for (let tx = Math.floor(x0 / TILE); tx < Math.ceil(x1 / TILE); tx++) {
        let sum = 0;
        const endY = Math.min(s.H, (ty + 1) * TILE), endX = Math.min(s.W, (tx + 1) * TILE);
        for (let y = ty * TILE; y < endY; y++) {
          for (let x = tx * TILE; x < endX; x++) {
            const p = y * s.W + x;
            let error = 0;
            for (let c = 0; c < s.C; c++) {
              const d = s.diff[p * s.C + c];
              error += (c === 3 ? s.alphaWeight : 1) * d * d;
            }
            s.pixelError[p] = error;
            sum += s.pixelError[p];
          }
        }
        s.tileErrors[ty * s.tileCols + tx] = sum;
      }
    }
  }

  function pickSeed(s, total) {
    let r = s.rnd() * total;
    let lo = 0, hi = s.tileCDF.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (r < s.tileCDF[mid]) hi = mid;
      else lo = mid + 1;
    }
    if (lo > 0) r -= s.tileCDF[lo - 1];
    const x0 = (lo % s.tileCols) * TILE, y0 = Math.floor(lo / s.tileCols) * TILE;
    const x1 = Math.min(s.W, x0 + TILE), y1 = Math.min(s.H, y0 + TILE);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const p = y * s.W + x;
        r -= s.pixelError[p];
        if (r < 0) return p;
      }
    }
    return y0 * s.W + x0;
  }

  // 沿射线量出颜色与当前残差仍相近的距离。远处采样间距随距离增长。
  function rayLength(s, x, y, dx, dy) {
    const center = (y * s.W + x) * s.C;
    const error = s.pixelError[y * s.W + x];
    const colorLimit = 3 * s.opt.colorStop ** 2 + Math.min(3 * 28 ** 2, error * 0.09);
    const residualLimit = 3 * 10 ** 2 + error * 0.45;
    const max = Math.min(0.65 * Math.max(s.W, s.H), 160);
    // 软笔触模式下 alpha 通道只是笔触自身的透明度，不参与「颜色相近」判定
    const channels = s.transparent ? s.C : 3;
    let distance = 1;
    for (; distance < max; distance += Math.max(1, Math.floor(distance / 9))) {
      const xx = Math.round(x + distance * dx), yy = Math.round(y + distance * dy);
      if (xx < 0 || xx >= s.W || yy < 0 || yy >= s.H) break;
      const i = (yy * s.W + xx) * s.C;
      let color = 0, residual = 0;
      for (let c = 0; c < channels; c++) {
        color += (s.target[i + c] - s.target[center + c]) ** 2;
        residual += (s.diff[i + c] - s.diff[center + c]) ** 2;
      }
      if (color > colorLimit || residual > residualLimit) break;
    }
    return distance - 0.5;
  }

  function regionStamps(s, pixel, visit) {
    const x = pixel % s.W, y = Math.floor(pixel / s.W);
    const direction = s.directions[pixel];
    const tangent = Number.isFinite(direction) ? direction : s.rnd() * Math.PI;
    for (const angle of [tangent, 0, Math.PI / 4]) {
      const dx = Math.cos(angle), dy = Math.sin(angle);
      const left = rayLength(s, x, y, -dx, -dy), right = rayLength(s, x, y, dx, dy);
      const up = rayLength(s, x, y, dy, -dx), down = rayLength(s, x, y, -dy, dx);
      const ax = (left + right) / 2, ay = (up + down) / 2;
      const cx = clamp(x + 0.5 + ((right - left) * dx - (down - up) * dy) / 2, 0.5, s.W - 0.5);
      const cy = clamp(y + 0.5 + ((right - left) * dy + (down - up) * dx) / 2, 0.5, s.H - 0.5);
      const major = Math.max(ax, ay), minor = Math.min(ax, ay);
      for (const scale of [1, 0.65]) {
        visit({ cx, cy, rx: Math.max(0.65, major * scale), ry: Math.max(0.6, minor * scale),
          angle: ax >= ay ? angle : angle + Math.PI / 2 });
      }
      const tx = Math.min(left, right), ty = Math.min(up, down);
      visit({ cx: x + 0.5, cy: y + 0.5, rx: Math.max(1, tx, ty), ry: Math.max(0.6, Math.min(tx, ty)),
        angle: tx >= ty ? angle : angle + Math.PI / 2 });
    }
    // 单像素特征和贴画布边缘的细线也应当有可行候选。
    visit({ cx: x + 0.5, cy: y + 0.5, rx: 0.5, ry: 0.5, angle: 0 });
  }

  function copyGeometry(dst, src) {
    dst.cx = src.cx;
    dst.cy = src.cy;
    dst.rx = src.rx;
    dst.ry = src.ry;
    dst.angle = src.angle;
  }

  function refineStamp(s, best, gain) {
    const min = s.opt.refineMinRadius;
    const maxWidth = Math.max(min, Math.min(s.W, s.H) * 0.7);
    const maxLength = Math.max(min, Math.max(s.W, s.H) * 0.7);
    const trial = {};
    function tryMove(key, step) {
      let moved = false;
      for (let i = 0; i < 4; i++) {
        copyGeometry(trial, best);
        trial[key] += step;
        trial.ry = clamp(trial.ry, min, maxWidth);
        trial.rx = clamp(trial.rx, trial.ry, maxLength);
        trial.cx = clamp(trial.cx, 0.5, s.W - 0.5);
        trial.cy = clamp(trial.cy, 0.5, s.H - 0.5);
        if (trial[key] === best[key]) break;
        const next = applyStamp(s, trial, false);
        if (next <= gain) break;
        copyGeometry(best, trial);
        gain = next;
        moved = true;
      }
      return moved;
    }
    const steps = { ry: Math.max(0.25, best.ry * 0.3), rx: Math.max(0.4, best.rx * 0.3),
      angle: Math.PI / 9, cx: Math.max(0.4, best.ry * 0.4), cy: Math.max(0.4, best.ry * 0.4) };
    // 成图中的细调从较小步长开始。长椭圆的角度步长随长宽比缩小。
    if (s.above) {
      steps.ry = Math.max(0.16, best.ry * 0.08);
      steps.rx = Math.max(0.22, best.rx * 0.08);
      steps.cx = steps.cy = Math.max(0.17, best.ry * 0.07);
      steps.angle = Math.min(0.16, steps.ry / best.rx);
    }
    const rounds = s.above ? s.opt.polishRounds : s.opt.refineRounds;
    const keys = Object.keys(steps);
    for (let round = 0; round < rounds; round++) {
      for (const key of keys) {
        if (!tryMove(key, steps[key])) tryMove(key, -steps[key]);
        steps[key] *= 0.5;
      }
    }
    return gain;
  }

  function stampExtent(st) {
    const cos = Math.cos(st.angle), sin = Math.sin(st.angle);
    return { x: Math.hypot(st.rx * cos, st.ry * sin), y: Math.hypot(st.rx * sin, st.ry * cos) };
  }

  function runStroke(s) {
    let total = 0;
    for (let i = 0; i < s.tileErrors.length; i++) {
      total += s.tileErrors[i];
      s.tileCDF[i] = total;
    }
    if (total <= s.opt.keepError) return -1;
    // 每个落笔点保留一个胜者。没有和新笔触碰到同一像素的候选，其收益仍然有效。
    const candidates = s.candidates;
    // 保留的候选够一轮时，减少 1/3 的新采样，仍持续探索其他区域。
    const trials = candidates.length >= s.opt.seedTrials ? Math.ceil(s.opt.seedTrials * 2 / 3) : s.opt.seedTrials;
    for (let k = 0; k < trials; k++) {
      let winner = null, gain = 0;
      regionStamps(s, pickSeed(s, total), (st) => {
        const score = applyStamp(s, st, false);
        if (score > gain) {
          winner = st;
          gain = score;
        }
      });
      if (winner) candidates.push({ st: winner, gain, extent: stampExtent(winner) });
    }
    if (!candidates.length) return 0;
    candidates.sort((a, b) => b.gain - a.gain);
    if (candidates.length > MAX_CANDIDATES) candidates.length = MAX_CANDIDATES;
    const { st: best, gain } = candidates.shift();
    refineStamp(s, best, gain);
    if (!applyStamp(s, best, true)) return 0;
    const bounds = stampExtent(best);
    // 两个椭圆相隔不足一个像素时，抗锯齿仍可能让它们影响同一个像素。
    s.candidates = candidates.filter(({ st, extent }) =>
      Math.abs(st.cx - best.cx) >= bounds.x + extent.x + 1 ||
      Math.abs(st.cy - best.cy) >= bounds.y + extent.y + 1);
    s.shapes.push(best);
    return 1;
  }

  // 完全不透明的覆盖单独计数，便于之后移除当前笔时恢复被遮住的层，避免除以零。
  function visibility(above, p) {
    return above.opaque[p] ? 0 : above.transmittance[p];
  }

  // 从顶层向下求每个图元仍可见的比例，并据此重新解一次源色。
  function polishColors(s, above) {
    const { transmittance, opaque } = above;
    transmittance.fill(1);
    opaque.fill(0);
    for (let j = s.shapes.length - 1; j >= 0; j--) {
      const st = s.shapes[j], rows = rasterizeStamp(s, st);
      const sum = s.meanDiff;
      sum.fill(0);
      let norm = 0;
      for (let k = 0; k < rows; k++) {
        const row = s.spans[3 * k] * s.W, end = row + s.spans[3 * k + 2];
        for (let p = row + s.spans[3 * k + 1]; p <= end; p++) {
          const w = visibility(above, p) * s.coverage[p] * st.alpha;
          norm += w * w;
          for (let c = 0; c < 3; c++) sum[c] += w * s.diff[p * s.C + c];
        }
      }
      const delta = [0, 0, 0];
      if (norm > 1e-12) {
        for (let c = 0; c < 3; c++) {
          const corrected = clamp(Math.round(st.color[c] + sum[c] / norm), 0, 255);
          delta[c] = corrected - st.color[c];
          st.color[c] = corrected;
          s.sumSq -= delta[c] * (2 * sum[c] - delta[c] * norm);
        }
      }
      for (let k = 0; k < rows; k++) {
        const row = s.spans[3 * k] * s.W, end = row + s.spans[3 * k + 2];
        for (let p = row + s.spans[3 * k + 1]; p <= end; p++) {
          const a = s.coverage[p] * st.alpha;
          const w = visibility(above, p) * a;
          if (a === 1) opaque[p]++;
          else transmittance[p] *= 1 - a;
          for (let c = 0; c < 3; c++) {
            const i = p * s.C + c;
            s.canvas[i] += w * delta[c];
            s.diff[i] = s.target[i] - s.canvas[i];
          }
        }
      }
    }
  }

  // 从成图中撤掉一笔。旧笔对最终像素的贡献 v = 上层透射率 × alpha × (源色 - 底色)。
  // 撤销后残差变成 d + v，旧笔收益为 (d + v)² - d²，可与新候选直接比较。
  function removeStamp(s, st) {
    const { above, spans, coverage, W, C, canvas, diff } = s;
    const rows = rasterizeStamp(s, st);
    let gain = 0;
    for (let k = 0; k < rows; k++) {
      const row = spans[3 * k] * W;
      const start = row + spans[3 * k + 1], end = row + spans[3 * k + 2];
      invalidateBlocks(s, start, end);
      for (let p = start; p <= end; p++) {
        const a = coverage[p] * st.alpha;
        if (a === 1) above.opaque[p]--;
        else above.transmittance[p] /= 1 - a;
        const w = a * visibility(above, p);
        for (let c = 0; c < C; c++) {
          const i = p * C + c, source = c === 3 ? 255 : st.color[c];
          const v = w * (source - canvas[i]);
          gain += (c === 3 ? s.alphaWeight : 1) * v * (2 * diff[i] + v);
          diff[i] += v;
        }
      }
    }
    return gain;
  }

  function polish(s) {
    const above = { transmittance: new Float64Array(s.N), opaque: new Uint16Array(s.N) };
    polishColors(s, above);
    if (s.opt.polishRounds <= 0 || s.opt.refineRounds <= 0) return;

    // 从底向顶重画，保留整张成图的残差。每次只替换当前一笔，上层的遮挡不变。
    s.above = above;
    clearCanvas(s);
    for (const st of s.shapes) {
      const previous = Math.max(0, removeStamp(s, st));
      const trial = { ...st };
      const initial = Math.max(previous, applyStamp(s, trial, false));
      const gain = refineStamp(s, trial, initial);
      if (gain > previous && applyStamp(s, trial, true)) Object.assign(st, trial);
      else paintStamp(s, st, rasterizeStamp(s, st));
    }
    s.above = null;
    refreshResidual(s);
    polishColors(s, above);
  }

  function step(s, maxStamps) {
    const start = s.kept, limit = Math.max(1, maxStamps | 0);
    while (!s.finished && s.kept - start < limit) {
      const kept = runStroke(s);
      s.attempts++;
      if (kept > 0) s.kept++;
      s.fails = kept === 0 ? s.fails + 1 : 0;
      if (kept < 0 || s.kept >= s.total || s.fails >= s.opt.maxConsecutiveFails) {
        s.finished = true;
        if (s.kept) polish(s);
      }
    }
    return { added: s.kept - start, done: s.kept, total: s.total, finished: s.finished, layer: 0 };
  }

  function run(s, chunk, onChunk) {
    for (;;) {
      const res = step(s, chunk);
      if (onChunk) onChunk(res);
      if (res.finished) return res;
    }
  }

  function buildMask(s) {
    const W = s.W;
    const H = s.H;
    const N = s.N;
    const alpha = s.origAlpha;
    const mask = new Uint8Array(N);
    if (s.transparent) {
      for (let i = 0; i < N; i++) mask[i] = alpha[i] > 0 ? 1 : 0;
      return mask;
    }
    let hasTransparent = false;
    for (let i = 0; i < N; i++) {
      if (alpha[i] < 255) {
        hasTransparent = true;
        break;
      }
    }
    if (hasTransparent) {
      const t = clamp(s.maskThreshold | 0, 1, 254);
      for (let i = 0; i < N; i++) mask[i] = alpha[i] >= t ? 1 : 0;
    } else {
      const target = s.target;
      const C = s.C;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let n = 0;
      const sample = (x, y) => {
        const o = (y * W + x) * C;
        sr += target[o];
        sg += target[o + 1];
        sb += target[o + 2];
        n += 1;
      };
      let step = Math.max(1, Math.floor(W / 64));
      for (let x = 0; x < W; x += step) {
        sample(x, 0);
        sample(x, H - 1);
      }
      step = Math.max(1, Math.floor(H / 64));
      for (let y = 0; y < H; y += step) {
        sample(0, y);
        sample(W - 1, y);
      }
      if (n === 0) {
        sr = 255;
        sg = 255;
        sb = 255;
        n = 1;
      }
      // Go 侧是整数除法得到边框色，这里保持一致
      const br = Math.floor(sr / n);
      const bg = Math.floor(sg / n);
      const bb = Math.floor(sb / n);
      for (let i = 0; i < N; i++) {
        const dr = target[i * C] - br;
        const dg = target[i * C + 1] - bg;
        const db = target[i * C + 2] - bb;
        mask[i] = Math.sqrt(dr * dr + dg * dg + db * db) > 40 ? 1 : 0;
      }
    }
    let any = false;
    let all = true;
    for (let i = 0; i < N; i++) {
      if (mask[i]) any = true;
      else all = false;
    }
    if (!any || all) return mask;

    const dilate = (src) => {
      const out = new Uint8Array(N);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          let on = 0;
          for (let dy = -1; dy <= 1 && !on; dy++) {
            const ny = y + dy;
            if (ny < 0 || ny >= H) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx;
              if (nx >= 0 && nx < W && src[ny * W + nx]) {
                on = 1;
                break;
              }
            }
          }
          out[y * W + x] = on;
        }
      }
      return out;
    };
    const erode = (src) => {
      const out = new Uint8Array(N);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          let on = 1;
          for (let dy = -1; dy <= 1 && on; dy++) {
            const ny = y + dy;
            if (ny < 0 || ny >= H) {
              on = 0;
              break;
            }
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx;
              if (nx < 0 || nx >= W || !src[ny * W + nx]) {
                on = 0;
                break;
              }
            }
          }
          out[y * W + x] = on;
        }
      }
      return out;
    };
    return dilate(erode(erode(dilate(mask))));
  }

  function hexColor(rgb) {
    return "#" + rgb.map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("");
  }

  /* 汇总输出。fullWidth/fullHeight 为原图分辨率，形状按比例放大到原图坐标。 */
  function finish(s, fullWidth, fullHeight) {
    const fw = fullWidth || s.W;
    const fh = fullHeight || s.H;
    const sx = fw / s.W;
    const sy = fh / s.H;
    const shapes = new Array(s.shapes.length);
    for (let i = 0; i < s.shapes.length; i++) {
      const st = s.shapes[i];
      const rgb = st.color;
      const a = Math.round(clamp(st.alpha, 0, 1) * 255);
      // 精修可能把角度推到任意区间；长轴 ≥ 短轴的椭圆以 180° 为周期，归一到 [0, 180) 与 Go 引擎一致
      let deg = ((st.angle * 180) / Math.PI) % 180;
      if (deg < 0) deg += 180;
      shapes[i] = {
        type: "circle",
        cx: round4(st.cx * sx),
        cy: round4(st.cy * sy),
        rx: round4(st.rx * sx),
        ry: round4(st.ry * sy),
        angle: round4(deg) % 180,
        color: hexColor(rgb),
        alpha: round4(st.alpha),
        packed_color: (((a << 24) | (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]) >>> 0),
      };
    }

    const mask = buildMask(s);
    let x0 = s.W;
    let y0 = s.H;
    let x1 = -1;
    let y1 = -1;
    let on = 0;
    for (let y = 0; y < s.H; y++) {
      for (let x = 0; x < s.W; x++) {
        if (mask[y * s.W + x]) {
          on += 1;
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    const bbox = on === 0
      ? [0, 0, fw, fh]
      : [Math.round(x0 * sx), Math.round(y0 * sy), Math.round((x1 + 1) * sx), Math.round((y1 + 1) * sy)];

    return {
      shapes,
      bbox,
      coverage: round4(on / s.N),
      // 工作分辨率的蒙版：255 = 前景，0 = 背景（供结果页叠加预览）
      mask: Uint8Array.from(mask, (v) => (v ? 255 : 0)),
      kept: s.kept,
      mse: Math.max(0, s.sumSq) / (s.N * 3),
      // 粗细笔现在共同竞争同一预算，诊断沿用一个自适应阶段的 Worker 协议。
      layers: [{ w: null, kept: s.kept, strokes: s.kept, attempts: s.attempts, exhausted: s.finished }],
    };
  }

  function canvasToRgba(s) {
    const out = new Uint8ClampedArray(s.N * 4);
    for (let p = 0; p < s.N; p++) {
      const i = p * s.C;
      const a = s.transparent ? s.canvas[i + 3] / 255 : 1;
      out[4 * p + 3] = Math.round(255 * a);
      for (let c = 0; c < 3; c++) {
        out[4 * p + c] = a > 1e-8 ? Math.round((s.canvas[i + c] - MID * (1 - a)) / a) : 0;
      }
    }
    return out;
  }

  function psnr(s) {
    return s.sumSq > 0 ? 10 * Math.log10(255 ** 2 * s.N * 3 / s.sumSq) : Infinity;
  }

  function psnrOnBackground(s, background) {
    if (!s.transparent) return psnr(s);
    let sq = 0;
    for (let p = 0; p < s.N; p++) {
      const i = p * 4, shift = (MID - background) * s.diff[i + 3] / 255;
      for (let c = 0; c < 3; c++) sq += (s.diff[i + c] + shift) ** 2;
    }
    return sq > 0 ? 10 * Math.log10(255 ** 2 * s.N * 3 / sq) : Infinity;
  }

  function psnrOnWhite(s) {
    return psnrOnBackground(s, 255);
  }

  return {
    DEFAULTS, create, step, run, finish, psnr, psnrOnWhite, psnrOnBackground, canvasToRgba, radiusFor,
    _internals: { applyStamp, rasterizeStamp, refineStamp },
  };
});
