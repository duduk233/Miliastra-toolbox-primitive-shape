/* StrokeEngine —— 纯 JavaScript 笔触式图元拟合引擎（无 DOM / 无 WASM / 无依赖）
 *
 * 与 Go primitive 的「随机撒候选 + 爬山」不同，这里是画家式的过程：
 *   1. 由粗到细分若干层，每层固定一种笔触半宽 w
 *   2. 每一笔落在「当前层尺度下误差最大」的位置
 *   3. 用结构张量求局部边缘方向，笔触沿等照度线行走（垂直于颜色梯度）
 *   4. 笔触 = 一串同角度的细长椭圆，沿路径排列；每个椭圆的颜色取其覆盖区域的目标均值
 *      （均值是该区域内平方误差最小的常数色，所以不需要再做爬山）
 *   5. 只有确实降低误差的椭圆才保留并计入图元预算
 *
 * 输出的形状与 WASM 引擎同格式（像素坐标、角度为度），可直接交给
 * local_fit.resultsToElements。角度约定与 Go 的 rotate() 一致：
 * 图像坐标（y 向下）下 rx 轴的方向角，resultsToElements 会取负变成编辑器的逆时针角。
 *
 * 同一份代码既能在 Web Worker 里通过 importScripts 加载，也能在 Node 里 require 做测试。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  root.StrokeEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const TAU = Math.PI * 2;

  const DEFAULTS = {
    seed: 1,
    // 笔触宽度（半宽，工作分辨率像素）。wMax 随短边缩放，逐层按 layerRatio 收窄到 wMin
    maxStrokeRatio: 1 / 6, // wMax = 短边 × 该比例
    maxStrokeClamp: [12, 40], // wMax 的上下限
    wMin: 1.5,
    layerRatio: 1.7,
    // 换层：由粗到细逐层推进，每层画到「这个尺度上已无值得画的地方」为止，不设预算比例上限。
    // 粗层受铺底色规则（coarseKeep*）约束，只画得出大色块，不会抢细层的活；
    // 预算因此按「误差本身的尺度分布」自然分配。
    // 局部精修：以落笔点为初值，对中心、长短轴、角度做坐标下降，使这枚椭圆消掉的误差最大。
    // Go 引擎靠随机撒点 + 爬山找好图元；这里起点已经很好（位置在误差最大处、长轴沿笔触方向），
    // 几轮小步搜索就能收敛。平坦处椭圆会长大（一个图元盖更多面积），线条上会收窄变长贴着线走。
    refineRounds: 3,
    refineMinRadius: 0.6, // 半轴下限（像素）
    refineMaxLength: 3, // 长轴最多伸到笔宽的多少倍
    refineMaxWidth: 1.6, // 短轴最多长到笔宽的多少倍
    // 粗层的铺底色规则：半宽 ≥ coarseKeepHigh 的层，椭圆必须消掉其覆盖区域内当前误差的至少
    // coarseKeepRatio ——「这枚椭圆压住的多半是画错的地方」，向细线性放宽到半宽 ≤ coarseKeepLow 时不再要求。
    // 这就是画家铺底色：大笔只在大片画错的地方落笔（天空、地面、球体），不会在已画对的区域里乱涂。
    // 曾试过更严的「画完后区域内残余误差够小」和「区域内细于笔宽的纹理能量够小」两条判据，想借此不让
    // 粗笔在线条密集处留雾：结果渐变（天空）上大椭圆残余天然大、被全部否决，有纹理的物体（金球）
    // 则完全打不了底只剩零星小点，预算反而全耗在平坦区。低预算下线条类图像的雾是铺底色的必然代价，
    // 预算充足时细层会把它抠干净（demo 1500 图元的保真度已高于 WASM 400）。
    coarseKeepRatio: 0.5,
    coarseKeepLow: 1.5,
    coarseKeepHigh: 3,
    maxConsecutiveFails: 32, // 连续这么多笔全部被否决 → 该层已无值得画的地方
    // 一笔画完后，把这笔覆盖的区域在本层屏蔽掉（半径 = 该值 × 笔宽，0 = 不屏蔽）。
    // 本意是「大笔扫过一遍就换细笔」，但实测对结果几乎没有影响（±0.1 dB）：粗层之所以不停，
    // 是因为画布上还有大片没被粗笔画过的区域，而不是反复涂同一处。默认关闭。
    blockAfterStroke: 0,
    // 椭圆长轴 = w × elongation（沿笔触方向），相邻椭圆间距 = w × spacing
    elongation: 1.6,
    // 相邻椭圆的中心间距（× 笔宽）。长轴是 1.6 倍笔宽，间距 1.6 时相邻两枚正好首尾相接，
    // 腰部收窄约 13%（看不出锯齿）；间距 2.0 能再多 0.2~0.5 dB，但腰部收窄 22%，粗笔会看出块感。
    spacing: 1.6,
    // 落笔点的横向候选（单位：笔触半宽）。0 = 骑在笔触中线上；±0.5 / ±1 = 贴着中线某一侧画。
    // 边缘处的误差多是「画布上的边缘偏了一点」，骑线的一枚纯色椭圆只会把边缘涂糊，
    // 贴边才能把偏掉的窄条补回来——相当于画家沿着轮廓的两侧分别描边。
    lanes: [0, 0.5, -0.5, 1, -1],
    // 行笔时的约束
    directionSmoothing: 0.45, // 每步向局部边缘方向靠拢的比例
    coherenceMin: 0.12, // 结构张量相干度低于此值视为「平坦区」，方向不可信
    maxTurnDeg: 70, // 单步转角超过此值即停笔（尖锐拐角）
    colorStop: 64, // 行笔处颜色偏离起笔色超过该值（RGB 距离，0-255）即停笔
    maxStrokeLength: 10, // 最长笔触 = 该倍数 × w
    minStrokeLength: 24, // 最长笔触的下限（像素）
    calmSteps: 3, // 连续走过多少步「误差已很低」的位置后停笔
    // 误差图：该层尺度下 blur(target - canvas) 的平方和；最大值低于 stopError 视为该层已完成
    stopError: 1.5,
    // 单个椭圆的保留条件：每像素（各通道之和）误差下降量超过 keepError 才保留。
    // 必须用绝对量而不是相对当前误差的比例——边缘处的椭圆内部方差很大，
    // 一枚纯色椭圆永远消不掉这部分方差，但它的确把该处的平均色差补平了。
    keepError: 0.5,
    minAlpha: 0.01, // PNG 模式下椭圆平均不透明度低于此值直接丢弃
    // PNG 模式：涂到完全透明区域上的代价（每像素 (alpha·255)² 之和）最多占本枚椭圆收益的这个比例。
    // 透明画布上的 alpha 只增不减，轮廓外多涂的一点永远擦不回来——实测「允许一点外溢」（0.15）会把
    // 环形图案的孔洞整个糊住（合成到白底 27.7 → 21.0 dB）。所以默认 0：椭圆必须落进不透明区域。
    spillShare: 0,
  };

  /* ------------------------------------------------------------------ 工具 */

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function round4(value) {
    return Math.round(value * 10000) / 10000;
  }

  /* mulberry32：确定性随机源，同一 seed 结果可复现 */
  function mulberry32(seed) {
    let a = (seed >>> 0) || 1;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* 三次盒式模糊近似高斯：单次盒宽 n = 2r+1 时总方差 = (n²-1)/4，令其等于 σ² */
  function radiusFor(sigma) {
    if (!(sigma >= 0.35)) return 0;
    return Math.max(1, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2));
  }

  /* ------------------------------------------------------- 可分离盒式模糊 */

  /* 「平面」= 一块交错通道的浮点缓冲及其尺寸：{ W, H, C, bufA, bufB, sums, hbuf }
   * bufA/bufB 是模糊的中间缓冲，sums/hbuf 是复用的临时空间。会话对象本身就是一个平面。 */

  function ensureHbuf(p, pixels) {
    if (!p.hbuf || p.hbuf.length < pixels * p.C) p.hbuf = new Float32Array(pixels * p.C);
  }

  /* 对 src 的 [x0,x1)×[y0,y1) 做一次盒式模糊（半径 r，越界按边缘像素重复），写入 dst 同区域。
   * 竖直方向要读上下各 r 行的水平结果，所以水平通道多算 [y0-r, y1+r+1) 这些行。 */
  function boxRect(p, src, dst, x0, y0, x1, y1, r) {
    const W = p.W;
    const H = p.H;
    const C = p.C;
    const cols = x1 - x0;
    const iy0 = Math.max(0, y0 - r);
    const iy1 = Math.min(H, y1 + r + 1);
    const inv = 1 / (2 * r + 1);
    const sums = p.sums;
    const tmp = p.hbuf;

    for (let y = iy0; y < iy1; y++) {
      const row = y * W;
      sums.fill(0);
      for (let k = -r; k <= r; k++) {
        const xk = row + clamp(x0 + k, 0, W - 1);
        for (let c = 0; c < C; c++) sums[c] += src[xk * C + c];
      }
      const trow = (y - iy0) * cols;
      const xr = x0 + r + 1;
      const xl = x0 - r;
      for (let x = 0; x < cols; x++) {
        const o = (trow + x) * C;
        for (let c = 0; c < C; c++) tmp[o + c] = sums[c] * inv;
        const a = (row + clamp(xr + x, 0, W - 1)) * C;
        const b = (row + clamp(xl + x, 0, W - 1)) * C;
        for (let c = 0; c < C; c++) sums[c] += src[a + c] - src[b + c];
      }
    }

    const yu = y0 + r + 1;
    const yd = y0 - r;
    for (let x = x0; x < x1; x++) {
      sums.fill(0);
      for (let k = -r; k <= r; k++) {
        const o = ((clamp(y0 + k, 0, H - 1) - iy0) * cols + (x - x0)) * C;
        for (let c = 0; c < C; c++) sums[c] += tmp[o + c];
      }
      for (let y = y0; y < y1; y++) {
        const o = (y * W + x) * C;
        for (let c = 0; c < C; c++) dst[o + c] = sums[c] * inv;
        const a = ((clamp(yu + (y - y0), 0, H - 1) - iy0) * cols + (x - x0)) * C;
        const b = ((clamp(yd + (y - y0), 0, H - 1) - iy0) * cols + (x - x0)) * C;
        for (let c = 0; c < C; c++) sums[c] += tmp[a + c] - tmp[b + c];
      }
    }
  }

  /* 对 rect 做三次盒式模糊（≈高斯，σ 见 radiusFor），结果写入 dst 的 rect。
   * 每一次盒式模糊要读 rect 外扩 r 的数据，所以由外向内逐级收缩，最外层直接读全局 src。
   * dst 不能是 p.bufA（它第一个被用作中间缓冲）。 */
  function gaussRect(p, src, dst, x0, y0, x1, y1, r) {
    const W = p.W;
    const H = p.H;
    x0 = clamp(x0 | 0, 0, W);
    y0 = clamp(y0 | 0, 0, H);
    x1 = clamp(x1 | 0, 0, W);
    y1 = clamp(y1 | 0, 0, H);
    if (x1 <= x0 || y1 <= y0) return;
    if (r <= 0) {
      for (let y = y0; y < y1; y++) {
        const o = (y * W + x0) * p.C;
        dst.set(src.subarray(o, o + (x1 - x0) * p.C), o);
      }
      return;
    }
    const outer = 6 * r + 6;
    const middle = 4 * r + 4;
    const inner = 2 * r + 2;
    const ax0 = Math.max(0, x0 - outer);
    const ay0 = Math.max(0, y0 - outer);
    const ax1 = Math.min(W, x1 + outer);
    const ay1 = Math.min(H, y1 + outer);
    ensureHbuf(p, (ay1 - ay0) * (ax1 - ax0));
    boxRect(p, src, p.bufA, ax0, ay0, ax1, ay1, r);
    boxRect(
      p, p.bufA, p.bufB,
      Math.max(0, x0 - middle), Math.max(0, y0 - middle), Math.min(W, x1 + middle), Math.min(H, y1 + middle), r
    );
    boxRect(
      p, p.bufB, dst,
      Math.max(0, x0 - inner), Math.max(0, y0 - inner), Math.min(W, x1 + inner), Math.min(H, y1 + inner), r
    );
  }

  /* ------------------------------------------------------------ 会话创建 */

  function planLayers(s) {
    const o = s.opt;
    const minSide = Math.min(s.W, s.H);
    let wMax = clamp(minSide * o.maxStrokeRatio, o.maxStrokeClamp[0], o.maxStrokeClamp[1]);
    wMax = Math.min(wMax, minSide * 0.45);
    const wMin = Math.min(o.wMin, wMax);
    const widths = [];
    for (let w = wMax; w > wMin * 1.05; w /= o.layerRatio) widths.push(w);
    widths.push(wMin);
    return widths.map((w) => ({
      w,
      relKeep: o.coarseKeepRatio * clamp((w - o.coarseKeepLow) / Math.max(1e-6, o.coarseKeepHigh - o.coarseKeepLow), 0, 1),
      r: 0,
      stride: Math.max(1, Math.round(w / 3)),
      errScale: 1,
      errR: 0,
      kept: 0,
      attempts: 0,
      fails: 0, // 连续被否决的笔数
      strokes: 0,
      exhausted: false, // 该层已无值得画的地方（单调阶梯：之后不再回来）
    }));
  }

  /* options:
   *   width, height        工作分辨率
   *   data                 Uint8ClampedArray，直通 RGBA（width*height*4）
   *   transparent          true = PNG 模式（在预乘空间拟合，输出带不透明度）；false = 先合成到白底
   *   numPrimitives        图元预算（椭圆总数）
   *   maskThreshold        不透明图的蒙版阈值（与 WASM 一致）
   *   seed / params        随机种子 / 覆盖 DEFAULTS
   */
  function create(options) {
    const opt = Object.assign({}, DEFAULTS, options.params || {});
    const W = Math.max(1, options.width | 0);
    const H = Math.max(1, options.height | 0);
    const N = W * H;
    const transparent = Boolean(options.transparent);
    const C = transparent ? 4 : 3;
    const data = options.data;

    const s = {
      W, H, N, C, transparent, opt,
      rnd: mulberry32(opt.seed),
      maskThreshold: options.maskThreshold != null ? options.maskThreshold : 127,
      total: Math.max(1, options.numPrimitives | 0),
      target: new Float32Array(N * C),
      canvas: new Float32Array(N * C),
      diff: new Float32Array(N * C),
      bufA: new Float32Array(N * C),
      bufB: new Float32Array(N * C),
      tgtBlur: null,
      sums: new Float64Array(C),
      sumsCv: new Float64Array(C),
      hbuf: null,
      err: new Float32Array(0),
      errW: W,
      errH: H,
      errPlane: null,
      smallPlane: null,
      blocked: null,
      orientX: null,
      orientY: null,
      lum: new Float32Array(N),
      tensor: new Float32Array(N * 3),
      // 结构张量是 3 通道：借用会话的中间缓冲（N*3 ≤ N*C）
      tensorPlane: { W, H, C: 3, bufA: null, bufB: null, sums: new Float64Array(3), hbuf: null },
      origAlpha: new Uint8Array(N),
      spans: new Int32Array((Math.min(W, H) * 2 + 8) * 3),
      paint: new Float64Array(4),
      shapes: [],
      kept: 0,
      sumSq: 0,
      layerIndex: 0,
      finished: false,
      started: false,
    };
    s.tensorPlane.bufA = s.bufA;
    s.tensorPlane.bufB = s.bufB;

    let sumSq = 0;
    for (let i = 0; i < N; i++) {
      const a = data[i * 4 + 3] / 255;
      s.origAlpha[i] = data[i * 4 + 3];
      for (let c = 0; c < 3; c++) {
        const v = data[i * 4 + c];
        // 透明：预乘；不透明：合成到白底（与 prepareTarget 一致）
        s.target[i * C + c] = transparent ? v * a : v * a + 255 * (1 - a);
      }
      if (transparent) s.target[i * C + 3] = a * 255;
      for (let c = 0; c < C; c++) {
        const cv = transparent ? 0 : 255;
        const d = s.target[i * C + c] - cv;
        s.canvas[i * C + c] = cv;
        s.diff[i * C + c] = d;
        sumSq += d * d;
      }
    }
    s.sumSq = sumSq;
    s.layers = planLayers(s);
    return s;
  }

  /* ---------------------------------------------------------- 误差图 */

  /* 误差图 = Σ_c blur_σ(target - canvas)²，σ 由该层笔触宽度决定。
   * 粗层的误差图本身很平滑，所以放到缩小 f 倍的小图上算（半径同步缩到 3 以内），
   * 计算量降 f² 倍。err 始终是小图尺度：
   *   小图 (ix, iy)  ↔  原图中心 ((ix+0.5)f, (iy+0.5)f) */
  function setupErrPlane(s, layer) {
    const full = radiusFor(layer.w / 2);
    let f = 1;
    let r = full;
    while (r > 3) {
      f *= 2;
      r = Math.max(1, Math.round(full / f));
    }
    layer.r = full;
    layer.errScale = f;
    layer.errR = r;
    const ew = Math.ceil(s.W / f);
    const eh = Math.ceil(s.H / f);
    const n = ew * eh;
    s.errW = ew;
    s.errH = eh;
    if (s.err.length < n) s.err = new Float32Array(n);
    s.blocked = new Uint8Array(n);
    if (f > 1 && (!s.smallPlane || s.smallPlane.W !== ew || s.smallPlane.H !== eh)) {
      s.smallPlane = {
        W: ew, H: eh, C: s.C,
        bufA: new Float32Array(n * s.C),
        bufB: new Float32Array(n * s.C),
        src: new Float32Array(n * s.C),
        sums: new Float64Array(s.C),
        hbuf: null,
      };
    }
    s.errPlane = f > 1 ? s.smallPlane : s;
  }

  /* 把 diff 在小图区域 [sx0,sx1)×[sy0,sy1) 上做 f×f 块平均 */
  function downsampleDiff(s, sx0, sy0, sx1, sy1) {
    const f = s.layers[s.layerIndex].errScale;
    const W = s.W;
    const H = s.H;
    const C = s.C;
    const ew = s.errW;
    const diff = s.diff;
    const dst = s.smallPlane.src;
    const sums = s.smallPlane.sums;
    for (let sy = sy0; sy < sy1; sy++) {
      const y0 = sy * f;
      const y1 = Math.min(H, y0 + f);
      for (let sx = sx0; sx < sx1; sx++) {
        sums.fill(0);
        const x0 = sx * f;
        const x1 = Math.min(W, x0 + f);
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const o = (y * W + x) * C;
            for (let c = 0; c < C; c++) sums[c] += diff[o + c];
          }
        }
        const inv = 1 / ((y1 - y0) * (x1 - x0));
        const o = (sy * ew + sx) * C;
        for (let c = 0; c < C; c++) dst[o + c] = sums[c] * inv;
      }
    }
  }

  /* 只重算原图坐标 rect（可越界）对应的误差图区域 */
  function updateErr(s, fx0, fy0, fx1, fy1) {
    const layer = s.layers[s.layerIndex];
    const f = layer.errScale;
    const ew = s.errW;
    const eh = s.errH;
    const C = s.C;
    const sx0 = clamp(Math.floor(fx0 / f), 0, ew);
    const sy0 = clamp(Math.floor(fy0 / f), 0, eh);
    const sx1 = clamp(Math.ceil(fx1 / f), 0, ew);
    const sy1 = clamp(Math.ceil(fy1 / f), 0, eh);
    if (sx1 <= sx0 || sy1 <= sy0) return;
    const p = s.errPlane;
    if (f > 1) downsampleDiff(s, sx0, sy0, sx1, sy1);
    // 半径为 0 时 gaussRect 只是拷贝；否则 bufA 先当中间缓冲、最后在其上直接写结果
    gaussRect(p, f > 1 ? p.src : s.diff, p.bufA, sx0, sy0, sx1, sy1, layer.errR);
    const buf = p.bufA;
    const err = s.err;
    for (let y = sy0; y < sy1; y++) {
      const row = y * ew;
      for (let x = sx0; x < sx1; x++) {
        const o = (row + x) * C;
        let e = 0;
        for (let c = 0; c < C; c++) {
          const v = buf[o + c];
          e += v * v;
        }
        err[row + x] = e;
      }
    }
  }

  function errAt(s, x, y) {
    const f = s.layers[s.layerIndex].errScale;
    const ix = clamp((x / f) | 0, 0, s.errW - 1);
    const iy = clamp((y / f) | 0, 0, s.errH - 1);
    return s.err[iy * s.errW + ix];
  }

  /* 该层未屏蔽位置里误差最大的地方（按 stride 抽样），返回原图坐标 */
  function argmaxErr(s) {
    const layer = s.layers[s.layerIndex];
    const ew = s.errW;
    const eh = s.errH;
    const err = s.err;
    const blocked = s.blocked;
    const stride = Math.max(1, Math.round(layer.stride / layer.errScale));
    let best = -1;
    let bx = 0;
    let by = 0;
    for (let y = 0; y < eh; y += stride) {
      const row = y * ew;
      for (let x = 0; x < ew; x += stride) {
        const i = row + x;
        if (!blocked[i] && err[i] > best) {
          best = err[i];
          bx = x;
          by = y;
        }
      }
    }
    const f = layer.errScale;
    return { x: (bx + 0.5) * f, y: (by + 0.5) * f, e: best };
  }

  function blockDisk(s, cx, cy, radius) {
    const f = s.layers[s.layerIndex].errScale;
    const ew = s.errW;
    const eh = s.errH;
    const blocked = s.blocked;
    const r = Math.max(1, radius / f);
    const r2 = r * r;
    const ccx = cx / f - 0.5;
    const ccy = cy / f - 0.5;
    const y0 = Math.max(0, Math.floor(ccy - r));
    const y1 = Math.min(eh - 1, Math.ceil(ccy + r));
    const x0 = Math.max(0, Math.floor(ccx - r));
    const x1 = Math.min(ew - 1, Math.ceil(ccx + r));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - ccx;
        const dy = y - ccy;
        if (dx * dx + dy * dy <= r2) blocked[y * ew + x] = 1;
      }
    }
  }

  /* ---------------------------------------------------------- 每层预处理 */

  /* 结构张量方向场：ox = c·cos2φ、oy = c·sin2φ（φ = 梯度方向，c = 相干度）。
   * 用倍角表示是为了行笔时能对方向做线性插值；取方向时由 orientationAt 还原，笔触方向 = φ + 90°。 */
  function computeOrientation(s, layer) {
    const W = s.W;
    const H = s.H;
    const N = s.N;
    const C = s.C;
    const blur = s.tgtBlur;
    const lum = s.lum;
    for (let i = 0; i < N; i++) {
      lum[i] = 0.299 * blur[i * C] + 0.587 * blur[i * C + 1] + 0.114 * blur[i * C + 2];
    }
    const tensor = s.tensor;
    for (let y = 0; y < H; y++) {
      const yu = (y > 0 ? y - 1 : y) * W;
      const yd = (y < H - 1 ? y + 1 : y) * W;
      for (let x = 0; x < W; x++) {
        const xl = x > 0 ? x - 1 : x;
        const xr = x < W - 1 ? x + 1 : x;
        const gx = (lum[y * W + xr] - lum[y * W + xl]) * 0.5;
        const gy = (lum[yd + x] - lum[yu + x]) * 0.5;
        const o = (y * W + x) * 3;
        tensor[o] = gx * gx;
        tensor[o + 1] = gy * gy;
        tensor[o + 2] = gx * gy;
      }
    }
    gaussRect(s.tensorPlane, tensor, s.bufB, 0, 0, W, H, Math.min(radiusFor(Math.max(layer.w, 1.5)), 20));
    const t = s.bufB;
    const ox = s.orientX;
    const oy = s.orientY;
    for (let i = 0; i < N; i++) {
      const o = i * 3;
      const xx = t[o];
      const yy = t[o + 1];
      const xy = t[o + 2];
      const trace = xx + yy;
      if (trace > 1e-12) {
        ox[i] = (xx - yy) / trace;
        oy[i] = (2 * xy) / trace;
      } else {
        ox[i] = 0;
        oy[i] = 0;
      }
    }
  }

  function beginLayer(s, index) {
    const layer = s.layers[index];
    s.layerIndex = index;
    layer.fails = 0;
    setupErrPlane(s, layer);
    // 单调阶梯下每层只进入一次，模糊目标与方向场直接算、不缓存
    s.tgtBlur = new Float32Array(s.N * s.C);
    s.orientX = new Float32Array(s.N);
    s.orientY = new Float32Array(s.N);
    gaussRect(s, s.target, s.tgtBlur, 0, 0, s.W, s.H, layer.r);
    computeOrientation(s, layer);
    // 误差图依赖画布
    updateErr(s, 0, 0, s.W, s.H);
  }

  /* -------------------------------------------------------------- 采样 */

  function bilinear(arr, channel, C, x, y, s) {
    const W = s.W;
    const H = s.H;
    x = clamp(x, 0, W - 1);
    y = clamp(y, 0, H - 1);
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const x1 = Math.min(W - 1, x0 + 1);
    const y1 = Math.min(H - 1, y0 + 1);
    const fx = x - x0;
    const fy = y - y0;
    const a = arr[(y0 * W + x0) * C + channel] * (1 - fx) + arr[(y0 * W + x1) * C + channel] * fx;
    const b = arr[(y1 * W + x0) * C + channel] * (1 - fx) + arr[(y1 * W + x1) * C + channel] * fx;
    return a * (1 - fy) + b * fy;
  }

  /* 取 (x,y) 处的行笔方向（等照度线方向 = 梯度方向旋转 90°）。
   * 方向场存的是梯度方向 θ 的倍角表示 (cos2θ, sin2θ)——倍角才能在相邻像素梯度相反时做线性插值——
   * 所以要先用半角公式还原出 (cosθ, sinθ)，再旋转 90° 得 (−sinθ, cosθ)。
   * 不能直接对 (cos2θ, sin2θ) 旋转 90°：那是 2θ+90°，只在梯度恰好水平/竖直时碰巧正确。 */
  function orientationAt(s, x, y, out) {
    const ox = bilinear(s.orientX, 0, 1, x, y, s);
    const oy = bilinear(s.orientY, 0, 1, x, y, s);
    const coh = Math.sqrt(ox * ox + oy * oy);
    out.coh = coh;
    if (coh > 1e-9) {
      const cos2 = ox / coh;
      const sin2 = oy / coh;
      const cosT = Math.sqrt(Math.max(0, (1 + cos2) / 2)); // 取 cosθ ≥ 0（方向无正负之分）
      let sinT = Math.sqrt(Math.max(0, (1 - cos2) / 2));
      if (sin2 < 0) sinT = -sinT; // sinθ·cosθ 与 sin2θ 同号
      out.tx = -sinT;
      out.ty = cosT;
    } else {
      out.tx = 0;
      out.ty = 0;
    }
  }

  /* -------------------------------------------------------------- 行笔 */

  /* 从 (x0,y0) 出发，沿等照度线向两侧行走。返回折线顶点 [x0,y0, x1,y1, ...]（起点在正中）
   * 及起点在折线中的序号。 */
  function traceStroke(s, layer, x0, y0) {
    const o = s.opt;
    const w = layer.w;
    const stepLen = Math.max(0.75, w * 0.5);
    const maxLen = Math.max(o.maxStrokeLength * w, o.minStrokeLength);
    const maxSteps = Math.ceil(maxLen / stepLen);
    const cosTurn = Math.cos((o.maxTurnDeg * Math.PI) / 180);
    const calmErr = o.stopError * 4;

    const start = { tx: 0, ty: 0, coh: 0 };
    orientationAt(s, x0, y0, start);
    let dirX;
    let dirY;
    if (start.coh >= o.coherenceMin) {
      dirX = start.tx;
      dirY = start.ty;
    } else {
      const a = s.rnd() * TAU;
      dirX = Math.cos(a);
      dirY = Math.sin(a);
    }
    const refR = bilinear(s.tgtBlur, 0, s.C, x0, y0, s);
    const refG = bilinear(s.tgtBlur, 1, s.C, x0, y0, s);
    const refB = bilinear(s.tgtBlur, 2, s.C, x0, y0, s);
    const colorStopSq = o.colorStop * o.colorStop * 3;

    const walk = (sign) => {
      const pts = [];
      let x = x0;
      let y = y0;
      let dx = dirX * sign;
      let dy = dirY * sign;
      let calm = 0;
      const here = { tx: 0, ty: 0, coh: 0 };
      for (let i = 0; i < maxSteps; i++) {
        x += dx * stepLen;
        y += dy * stepLen;
        if (x < 0 || y < 0 || x > s.W - 1 || y > s.H - 1) break;

        orientationAt(s, x, y, here);
        if (here.coh >= o.coherenceMin) {
          let tx = here.tx;
          let ty = here.ty;
          if (tx * dx + ty * dy < 0) {
            tx = -tx;
            ty = -ty;
          }
          // 转角过大：说明走到了拐角或撞上另一条边，停笔
          if (tx * dx + ty * dy < cosTurn) break;
          dx = dx * (1 - o.directionSmoothing) + tx * o.directionSmoothing;
          dy = dy * (1 - o.directionSmoothing) + ty * o.directionSmoothing;
          const norm = Math.sqrt(dx * dx + dy * dy) || 1;
          dx /= norm;
          dy /= norm;
        }

        const r = bilinear(s.tgtBlur, 0, s.C, x, y, s) - refR;
        const g = bilinear(s.tgtBlur, 1, s.C, x, y, s) - refG;
        const b = bilinear(s.tgtBlur, 2, s.C, x, y, s) - refB;
        if (r * r + g * g + b * b > colorStopSq) break;

        // 已经走到误差很低的区域：短暂穿过可以，持续平坦则停笔
        if (errAt(s, x, y) <= calmErr) calm += 1;
        else calm = 0;
        if (calm >= o.calmSteps) break;

        pts.push(x, y);
      }
      return pts;
    };

    const forward = walk(1);
    const backward = walk(-1);
    const pts = [];
    for (let i = backward.length - 2; i >= 0; i -= 2) pts.push(backward[i], backward[i + 1]);
    pts.push(x0, y0);
    for (let i = 0; i < forward.length; i += 2) pts.push(forward[i], forward[i + 1]);
    return { pts, startIndex: backward.length / 2 };
  }

  /* 沿折线按弧长等距取点，每个点放一枚长轴沿路径方向的细长椭圆 */
  function makeStamps(s, layer, traced) {
    const pts = traced.pts;
    const w = layer.w;
    const spacing = Math.max(0.5, w * s.opt.spacing);
    const rx = w * s.opt.elongation;
    const make = (cx, cy, angle) => ({ cx, cy, rx, ry: w, angle, count: 0, improve: 0 });
    const stamps = [];
    let px = pts[0];
    let py = pts[1];
    let angle = 0;
    if (pts.length >= 4) angle = Math.atan2(pts[3] - py, pts[2] - px);
    else angle = s.rnd() * Math.PI;
    stamps.push(make(px, py, angle));
    let next = spacing;
    let acc = 0;
    for (let i = 2; i < pts.length; i += 2) {
      const x = pts[i];
      const y = pts[i + 1];
      const seg = Math.sqrt((x - px) * (x - px) + (y - py) * (y - py));
      if (seg > 1e-9) {
        const segAngle = Math.atan2(y - py, x - px);
        while (acc + seg >= next) {
          const t = (next - acc) / seg;
          stamps.push(make(px + (x - px) * t, py + (y - py) * t, segAngle));
          next += spacing;
        }
        acc += seg;
      }
      px = x;
      py = y;
    }
    // 收笔：末尾剩余弧长超过半个间距时补一枚，避免笔尾留缺口
    if (acc - (next - spacing) > spacing * 0.45 && pts.length >= 4) {
      stamps.push(make(px, py, Math.atan2(py - pts[pts.length - 3], px - pts[pts.length - 4])));
    }
    // traced.startIndex 是折线顶点序号（顶点间距 stepLen），换成印章序号（印章间距 spacing），
    // 否则「离起笔点由近到远」会算错位置（顶点间距恒为 w/2，印章间距是 spacing，差一个比例）
    const stepLen = Math.max(0.75, w * 0.5);
    return { stamps, startIndex: traced.startIndex * (stepLen / spacing) };
  }

  /* ------------------------------------------------------------ 椭圆光栅 */

  /* 旋转椭圆的扫描线：每行解一个一元二次不等式得到 [xa, xb]（整数像素，含端点） */
  function rasterizeStamp(s, st) {
    const W = s.W;
    const H = s.H;
    const cos = Math.cos(st.angle);
    const sin = Math.sin(st.angle);
    const by = Math.sqrt((st.rx * sin) * (st.rx * sin) + (st.ry * cos) * (st.ry * cos));
    const y0 = Math.max(0, Math.ceil(st.cy - by));
    const y1 = Math.min(H - 1, Math.floor(st.cy + by));
    const irx2 = 1 / (st.rx * st.rx);
    const iry2 = 1 / (st.ry * st.ry);
    const a = cos * cos * irx2 + sin * sin * iry2;
    const bk = 2 * sin * cos * (irx2 - iry2);
    const ck = sin * sin * irx2 + cos * cos * iry2;
    const spans = s.spans;
    const cap = Math.floor(spans.length / 3);
    let n = 0;
    for (let y = y0; y <= y1 && n < cap; y++) {
      const u = y - st.cy;
      const b = bk * u;
      const c = ck * u * u - 1;
      const disc = b * b - 4 * a * c;
      if (disc < 0) continue;
      const sq = Math.sqrt(disc);
      // 根是相对椭圆中心的偏移，要加回中心横坐标
      let xa = Math.ceil(st.cx + (-b - sq) / (2 * a) - 1e-9);
      let xb = Math.floor(st.cx + (-b + sq) / (2 * a) + 1e-9);
      if (xa < 0) xa = 0;
      if (xb > W - 1) xb = W - 1;
      if (xa > xb) continue;
      spans[n * 3] = y;
      spans[n * 3 + 1] = xa;
      spans[n * 3 + 2] = xb;
      n += 1;
    }
    return n;
  }

  const stampColor = [0, 0, 0];

  /* 评估一枚椭圆：颜色 = 覆盖区域目标均值（平方误差最小的常数色），
   * 只有确实降低误差时才保留（commit=true 时真正画到画布上）。
   * 返回 { kept, improve, bbox:[x0,y0,x1,y1] } */
  function applyStamp(s, st, commit) {
    const W = s.W;
    const C = s.C;
    const target = s.target;
    const canvas = s.canvas;
    const diff = s.diff;
    const spans = s.spans;
    const n = rasterizeStamp(s, st);
    if (n === 0) return { kept: false, improve: 0, before: 0, bbox: null };

    const sums = s.sums;
    const sumsCv = s.sumsCv;
    const tr = s.transparent;
    sums.fill(0);
    if (tr) sumsCv.fill(0);
    let count = 0;
    for (let k = 0; k < n; k++) {
      const y = spans[k * 3];
      const xa = spans[k * 3 + 1];
      const xb = spans[k * 3 + 2];
      for (let x = xa; x <= xb; x++) {
        const o = (y * W + x) * C;
        for (let c = 0; c < C; c++) sums[c] += target[o + c];
        // 透明模式还要统计画布现状：本枚椭圆的 alpha / 颜色要按「已画了多少」来解
        if (tr) for (let c = 0; c < C; c++) sumsCv[c] += canvas[o + c];
      }
      count += xb - xa + 1;
    }

    // 导出的颜色是 8 位整数、不透明度保留 4 位小数，所以拟合时也用量化后的值
    let alpha = 1;
    let spill = 0; // 透明模式：涂到完全透明区域上的代价（见下）
    if (tr) {
      // 透明模式下画布的不透明度只增不减（source-over），所以**不能**取目标 alpha 的均值：
      // 密集处会层层叠加、越过目标（demo 实测 143 → 176），轮廓外还会积起一层擦不掉的雾。
      // 改为解「还差多少不透明度」：a_pix = (t_a − c_a) / (255 − c_a)，按 (255 − c_a) 加权平均。
      // 这个权重同时起到两个作用：已经画满的像素不再要求补色；目标为空的地方（t_a = 0）
      // 会把 alpha 拉低，于是椭圆不会往空处铺底。
      let need = 0;
      let weight = 0;
      let empty = 0; // 目标完全透明（t_a ≈ 0）的像素数：在这些地方落笔是不透明的净增加
      for (let k = 0; k < n; k++) {
        const y = spans[k * 3];
        const xa = spans[k * 3 + 1];
        const xb = spans[k * 3 + 2];
        for (let x = xa; x <= xb; x++) {
          const o = (y * W + x) * C;
          const ta = target[o + 3];
          if (ta < 8) empty += 1;
          const ca = canvas[o + 3];
          const den = 255 - ca;
          if (den <= 1) continue;
          const want = (ta - ca) / den;
          need += (want < 0 ? 0 : want > 1 ? 1 : want) * den;
          weight += den;
        }
      }
      alpha = weight > 1e-6 ? round4(need / weight) : 0;
      if (alpha < s.opt.minAlpha) return { kept: false, improve: 0, before: 0, bbox: null };
      // 轮廓外的新增不透明度是擦不掉的（source-over 只能加 alpha），所以对「涂到空处」单独计费：
      // 空处每像素的代价是 (alpha·255)²，要求它只占本枚椭圆收益的很小一部分。
      // 没有这条，精修会把粗笔撑到整幅图那么大（demo 第一枚 rx=120、ry=60，占画面 30%），
      // 在字形之外糊上一圈永远去不掉的淡蓝底。
      spill = empty * (alpha * 255) * (alpha * 255);
      // 颜色：给定 alpha 时使合成结果最接近目标的预乘空间最小二乘解
      const inv = 1 / count;
      const keep = 1 - alpha;
      for (let c = 0; c < 3; c++) {
        const premul = (sums[c] - sumsCv[c] * keep) * inv;
        stampColor[c] = clamp(Math.round(premul / alpha), 0, 255);
      }
    } else {
      // 不透明模式 alpha 恒为 1，合成等价于「整块替换」，区域均值就是最优常数色
      const k = 1 / count;
      for (let c = 0; c < 3; c++) stampColor[c] = clamp(Math.round(sums[c] * k), 0, 255);
    }
    const paint = s.paint;
    for (let c = 0; c < 3; c++) paint[c] = stampColor[c] * alpha;
    if (s.transparent) paint[3] = alpha * 255;
    const keepA = 1 - alpha;

    let before = 0;
    let after = 0;
    for (let k = 0; k < n; k++) {
      const y = spans[k * 3];
      const xa = spans[k * 3 + 1];
      const xb = spans[k * 3 + 2];
      for (let x = xa; x <= xb; x++) {
        const o = (y * W + x) * C;
        for (let c = 0; c < C; c++) {
          const t = target[o + c];
          const cv = canvas[o + c];
          const d0 = t - cv;
          const d1 = t - paint[c] - cv * keepA;
          before += d0 * d0;
          after += d1 * d1;
        }
      }
    }
    const improve = before - after;
    const layer = s.layers[s.layerIndex];
    // 三个条件都要满足：绝对的每像素下降量；粗层还要求消掉覆盖区域内足够的误差比例（铺底色规则）；
    // 透明模式还要求「涂到空处的代价」不超过收益的 spillShare（见 alpha 求解处）
    const kept =
      improve > count * s.opt.keepError &&
      improve > before * layer.relKeep &&
      (!tr || spill <= improve * s.opt.spillShare);
    st.count = count;
    st.improve = improve;
    st.alpha = alpha;
    st.color = [stampColor[0], stampColor[1], stampColor[2]];
    if (!kept) {
      return { kept: false, improve, before, bbox: null };
    }

    if (commit) {
      for (let k = 0; k < n; k++) {
        const y = spans[k * 3];
        const xa = spans[k * 3 + 1];
        const xb = spans[k * 3 + 2];
        for (let x = xa; x <= xb; x++) {
          const o = (y * W + x) * C;
          for (let c = 0; c < C; c++) {
            const cv = paint[c] + canvas[o + c] * keepA;
            canvas[o + c] = cv;
            diff[o + c] = target[o + c] - cv;
          }
        }
      }
      s.sumSq -= improve;
    }
    let minX = W;
    let maxX = -1;
    for (let k = 0; k < n; k++) {
      if (spans[k * 3 + 1] < minX) minX = spans[k * 3 + 1];
      if (spans[k * 3 + 2] > maxX) maxX = spans[k * 3 + 2];
    }
    return { kept: true, improve, before, bbox: [minX, spans[0], maxX + 1, spans[(n - 1) * 3] + 1] };
  }

  /* -------------------------------------------------------------- 主循环 */

  /* 局部精修：以候选椭圆为初值，对短轴、长轴、角度、中心做坐标下降。
   * 只接受「仍通过保留条件、且误差下降更多」的改动；每个方向只要在进步就继续走（最多 4 步），
   * 共 refineRounds 轮，每轮步长减半。短轴限制在 [refineMinRadius, w×refineMaxWidth]，
   * 长轴 ≥ 短轴且 ≤ w×refineMaxLength（保持「长轴沿笔触方向」的约定，角度才不会二义）。
   * 返回 { st, res }：初值（钳到图内后）不合格时原样返回（res.kept = false）。 */
  function refineStamp(s, st0) {
    const layer = s.layers[s.layerIndex];
    const o = s.opt;
    const w = layer.w;

    const ryMin = o.refineMinRadius;
    const ryMax = w * o.refineMaxWidth;
    const rxMax = w * o.refineMaxLength;
    const norm = (ang) => {
      const pi = Math.PI;
      let a = ang % pi;
      if (a < 0) a += pi;
      return a;
    };
    const clampShape = (t) => {
      t.ry = clamp(t.ry, ryMin, ryMax);
      t.rx = clamp(t.rx, Math.max(t.ry, ryMin), rxMax);
      t.angle = norm(t.angle);
      t.cx = clamp(t.cx, 0, s.W - 1);
      t.cy = clamp(t.cy, 0, s.H - 1);
    };
    // 落笔点带横向偏移，可能落在图外：先把初值钳到合法范围再评估
    const best = Object.assign({}, st0);
    clampShape(best);
    const firstRes = applyStamp(s, best, false);
    if (!firstRes.kept) return { st: best, res: firstRes };
    let bestImprove = firstRes.improve;
    const trial = Object.assign({}, best);
    const attempt = (key, delta) => {
      let moved = false;
      for (let i = 0; i < 4; i++) {
        Object.assign(trial, best);
        trial[key] = best[key] + delta;
        clampShape(trial);
        if (trial[key] === best[key]) break;
        const res = applyStamp(s, trial, false);
        if (!res.kept || res.improve <= bestImprove) break;
        Object.assign(best, trial);
        bestImprove = res.improve;
        moved = true;
      }
      return moved;
    };

    let dRy = Math.max(0.25, w * 0.35);
    let dRx = Math.max(0.4, w * 0.6);
    let dAng = (20 * Math.PI) / 180;
    let dC = Math.max(0.4, w * 0.4);
    for (let round = 0; round < o.refineRounds; round++) {
      if (!attempt("ry", dRy)) attempt("ry", -dRy);
      if (!attempt("rx", dRx)) attempt("rx", -dRx);
      if (!attempt("angle", dAng)) attempt("angle", -dAng);
      if (!attempt("cx", dC)) attempt("cx", -dC);
      if (!attempt("cy", dC)) attempt("cy", -dC);
      dRy *= 0.5;
      dRx *= 0.5;
      dAng *= 0.5;
      dC *= 0.5;
    }
    const res = applyStamp(s, best, false);
    return { st: best, res };
  }

  /* 画一笔：选点 → 行笔 → 沿途放椭圆（每个落笔点先在几条横向候选里挑最好的，再做局部精修）。
   * 返回本笔保留的椭圆数（0 = 整笔被否决，-1 = 该层已无值得画的地方） */
  function runStroke(s) {
    const layer = s.layers[s.layerIndex];
    const pick = argmaxErr(s);
    if (pick.e < 0 || pick.e <= s.opt.stopError) return -1;

    const traced = traceStroke(s, layer, pick.x, pick.y);
    const { stamps, startIndex } = makeStamps(s, layer, traced);
    // 按「离起笔点由近到远」落笔：预算不够画完整笔时，从笔的两端截断而不是从一侧截断
    const remaining = s.total - s.kept;
    const order = new Array(stamps.length);
    for (let i = 0; i < stamps.length; i++) order[i] = i;
    order.sort((a, b) => Math.abs(a - startIndex) - Math.abs(b - startIndex));
    const lanes = s.opt.lanes;
    const laneOf = new Map();
    for (let li = 0; li < lanes.length; li++) laneOf.set(lanes[li], li);
    let kept = 0;
    let x0 = s.W;
    let y0 = s.H;
    let x1 = 0;
    let y1 = 0;
    const centers = [];
    const commit = (st) => {
      const res = applyStamp(s, st, true);
      if (!res.kept) return false;
      kept += 1;
      s.shapes.push(st);
      centers.push(st.cx, st.cy);
      const b = res.bbox;
      if (b[0] < x0) x0 = b[0];
      if (b[1] < y0) y0 = b[1];
      if (b[2] > x1) x1 = b[2];
      if (b[3] > y1) y1 = b[3];
      return true;
    };
    for (let k = 0; k < order.length && kept < remaining; k++) {
      const base = stamps[order[k]];
      const nx = -Math.sin(base.angle);
      const ny = Math.cos(base.angle);
      // 每个落笔点各自选横向位置：对当前画布逐个试算，在能通过保留条件的候选里取误差下降最多的
      let best = null;
      let bestImprove = -Infinity;
      let bestOff = 0;
      for (let li = 0; li < lanes.length; li++) {
        const off = lanes[li];
        const st = off === 0 ? base : {
          cx: base.cx + nx * off * layer.w,
          cy: base.cy + ny * off * layer.w,
          rx: base.rx,
          ry: base.ry,
          angle: base.angle,
          count: 0,
          improve: 0,
        };
        const probe = applyStamp(s, st, false);
        if (probe.kept && probe.improve > bestImprove) {
          bestImprove = probe.improve;
          best = st;
          bestOff = off;
        }
      }
      if (!best) continue;
      commit(refineStamp(s, best).st);
      // 这一侧补好后，对侧如果仍有误差就再补一枚（中线落笔没有对侧）
      const mirrorIdx = laneOf.get(-bestOff);
      if (bestOff !== 0 && mirrorIdx !== undefined && kept < remaining) {
        const off = lanes[mirrorIdx];
        const mirror = {
          cx: base.cx + nx * off * layer.w,
          cy: base.cy + ny * off * layer.w,
          rx: base.rx,
          ry: base.ry,
          angle: base.angle,
          count: 0,
          improve: 0,
        };
        if (applyStamp(s, mirror, false).kept) commit(refineStamp(s, mirror).st);
      }
    }
    layer.strokes += 1;
    if (kept === 0) {
      // 整笔无效：屏蔽起笔点附近（约一支笔的宽度），避免沿着同一条细线反复无效起笔
      blockDisk(s, pick.x, pick.y, Math.max(2, layer.w * 2));
      return 0;
    }
    // 这一笔扫过的区域在本层视为「已画」：画家不会用同一支大笔反复涂同一片地方。
    // 屏蔽半径略小于笔宽，留出重叠余量，避免笔画之间出现没画到的缝。
    if (s.opt.blockAfterStroke > 0) {
      const br = Math.max(1.5, layer.w * s.opt.blockAfterStroke);
      for (let i = 0; i < centers.length; i += 2) blockDisk(s, centers[i], centers[i + 1], br);
    }
    // 误差图受笔触影响的范围 = 包围盒外扩 3 个模糊半径
    updateErr(s, x0 - layer.r * 3 - 1, y0 - layer.r * 3 - 1, x1 + layer.r * 3 + 1, y1 + layer.r * 3 + 1);
    return kept;
  }

  /* 该层已画不出值得画的东西：标记完成并进入下一层；已是最后一层则整个拟合结束 */
  function advanceLayer(s) {
    s.layers[s.layerIndex].exhausted = true;
    if (s.layerIndex + 1 >= s.layers.length) {
      s.finished = true;
      return;
    }
    beginLayer(s, s.layerIndex + 1);
  }

  /* 推进拟合，直到新增 maxStamps 枚椭圆或结束。可分块多次调用以便上报进度。 */
  function step(s, maxStamps) {
    if (s.finished) return { added: 0, done: s.kept, total: s.total, finished: true, layer: s.layerIndex };
    if (!s.started) {
      s.started = true;
      beginLayer(s, 0);
    }
    const start = s.kept;
    const limit = Math.max(1, maxStamps | 0);
    while (s.kept - start < limit && !s.finished) {
      const layer = s.layers[s.layerIndex];
      const kept = runStroke(s);
      layer.attempts += 1;
      if (kept > 0) {
        layer.kept += kept;
        s.kept += kept;
        layer.fails = 0;
      } else if (kept < 0) {
        advanceLayer(s);
      } else {
        layer.fails += 1;
        if (layer.fails >= s.opt.maxConsecutiveFails) advanceLayer(s);
      }
      // 预算用完必须立刻收尾：否则本块额度未尽时循环会继续起笔，而每一笔都只能保留 0 枚
      if (s.kept >= s.total) {
        s.finished = true;
        break;
      }
    }
    return { added: s.kept - start, done: s.kept, total: s.total, finished: s.finished, layer: s.layerIndex };
  }

  function run(s, chunk, onChunk) {
    for (;;) {
      const res = step(s, chunk);
      if (onChunk) onChunk(res);
      if (res.finished) return res;
    }
  }

  /* ---------------------------------------------------------------- 收尾 */

  /* 前景蒙版，与 WASM 引擎 binaryMask 一致：
   * 透明流 = 原 alpha > 0；带透明的图 = alpha ≥ 阈值；不透明图 = 与边框色距离 > 40；后两者做 3×3 闭+开 */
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
        angle: round4(deg),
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
      mse: s.sumSq / (s.N * s.C),
      layers: s.layers.map((l) => ({
        w: round4(l.w),
        kept: l.kept,
        strokes: l.strokes,
        attempts: l.attempts,
        exhausted: l.exhausted,
      })),
    };
  }

  /* 画布 → 直通 RGBA（测试与调试用；透明模式做反预乘） */
  function canvasToRgba(s) {
    const out = new Uint8ClampedArray(s.N * 4);
    for (let i = 0; i < s.N; i++) {
      const o = i * s.C;
      if (s.transparent) {
        const a = s.canvas[o + 3];
        out[i * 4 + 3] = clamp(Math.round(a), 0, 255);
        const k = a > 1e-6 ? 255 / a : 0;
        for (let c = 0; c < 3; c++) out[i * 4 + c] = clamp(Math.round(s.canvas[o + c] * k), 0, 255);
      } else {
        for (let c = 0; c < 3; c++) out[i * 4 + c] = clamp(Math.round(s.canvas[o + c]), 0, 255);
        out[i * 4 + 3] = 255;
      }
    }
    return out;
  }

  /* 引擎口径的 PSNR：不透明模式按 3 通道，透明模式按 4 通道预乘空间（含 alpha 误差）。
   * 这是优化目标本身，数字偏严，不适合直接给用户看（见 psnrOnWhite）。 */
  function psnr(s) {
    if (s.sumSq <= 0) return Infinity;
    return 10 * Math.log10((255 * 255) / (s.sumSq / (s.N * s.C)));
  }

  /* 白底口径的 PSNR：预乘画布与目标都合成到白底后比较 RGB。
   * 透明模式的任务在页面上就是叠在白底上看的，这才是「看起来有多像」的误差；引擎的 4 通道口径
   * 把 alpha 误差也平均进去，同一个结果 demo 400 图元只有 14.5 dB，与不透明任务不可比。 */
  function psnrOnWhite(s) {
    if (s.C === 3) return psnr(s);
    const N = s.N;
    const target = s.target;
    const canvas = s.canvas;
    let sq = 0;
    for (let i = 0; i < N; i++) {
      const o = i * s.C;
      const tw = 255 - target[o + 3];
      const cw = 255 - canvas[o + 3];
      for (let c = 0; c < 3; c++) {
        const d = target[o + c] + tw - canvas[o + c] - cw;
        sq += d * d;
      }
    }
    if (sq <= 0) return Infinity;
    return 10 * Math.log10((255 * 255) / (sq / (N * 3)));
  }

  // _internals 仅供测试与调试脚本使用，不属于对外接口
  return {
    DEFAULTS, create, step, run, finish, psnr, psnrOnWhite, canvasToRgba, radiusFor,
    _internals: { applyStamp, rasterizeStamp, traceStroke, makeStamps, argmaxErr, refineStamp },
  };
});
