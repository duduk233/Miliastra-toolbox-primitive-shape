// 笔触式引擎（web/stroke_engine.js）与 Worker 协议的 Node 测试。运行：node test_stroke_engine.mjs
// 不依赖任何第三方包；合成图全部在脚本内生成。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const SE = require(path.join(here, "web", "stroke_engine.js"));

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}\n    ${error && error.stack ? error.stack : error}`);
    process.exitCode = 1;
  }
}

/* ---------- 合成图 ---------- */

function makeImage(width, height, painter) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = painter(x, y);
      const o = (y * width + x) * 4;
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = a == null ? 255 : a;
    }
  }
  return data;
}

// 黑圆盘 + 灰色渐变背景：结构简单但不是纯平坦，足以让引擎画满预算
const W = 64;
const H = 64;
const disc = makeImage(W, H, (x, y) => {
  const dx = x - 32;
  const dy = y - 32;
  if (dx * dx + dy * dy < 14 * 14) return [20, 20, 20];
  const v = 180 + Math.round((x / W) * 60);
  return [v, v, v];
});

function runAll(data, num, options = {}) {
  const s = SE.create({ width: W, height: H, data, numPrimitives: num, seed: options.seed ?? 1, transparent: Boolean(options.transparent), params: options.params });
  const progress = [];
  let res;
  while (!(res = SE.step(s, options.chunk || 7)).finished) {
    progress.push(res);
    assert.ok(progress.length < 100000, "step 未收敛");
  }
  return { s, out: SE.finish(s, options.fullW || W, options.fullH || H), progress };
}

/* ---------- 测试 ---------- */

await test("确定性：同输入两次结果逐字节相同（分块大小也不影响结果）", () => {
  const a = runAll(disc, 60).out.shapes;
  const b = runAll(disc, 60).out.shapes;
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.deepEqual(runAll(disc, 60, { seed: 1, chunk: 1 }).out.shapes, a);
  assert.notDeepEqual(runAll(disc, 60, { seed: 0 }).out.shapes, a);
});

await test("预算守恒：恰好用满预算、分块推进不超发、进度单调", () => {
  const { out, progress } = runAll(disc, 60, { chunk: 7 });
  assert.equal(out.shapes.length, 60);
  assert.equal(out.kept, 60);
  let last = 0;
  for (const p of progress) {
    assert.ok(p.done >= last && p.done <= 60, `进度非单调 ${last} → ${p.done}`);
    last = p.done;
  }
  // 预算用完后再 step 不会再加图元
  const s = SE.create({ width: W, height: H, data: disc, numPrimitives: 5, seed: 1 });
  SE.run(s, 100);
  const before = s.shapes.length;
  SE.step(s, 100);
  assert.equal(s.shapes.length, before);
});

await test("预算很小（1 / 2 枚）也能正常结束", () => {
  for (const n of [1, 2, 3]) {
    const { out } = runAll(disc, n);
    assert.ok(out.shapes.length >= 1 && out.shapes.length <= n, `n=${n} 得到 ${out.shapes.length}`);
  }
});

await test("输出格式：坐标在图内、rx ≥ ry > 0、角度 ∈ [0,180)、颜色与 packed_color 合法", () => {
  const { out } = runAll(disc, 80);
  for (const sh of out.shapes) {
    assert.equal(sh.type, "circle");
    assert.ok(sh.cx >= 0 && sh.cx < W, `cx=${sh.cx}`);
    assert.ok(sh.cy >= 0 && sh.cy < H, `cy=${sh.cy}`);
    assert.ok(sh.ry > 0 && sh.rx >= sh.ry, `rx=${sh.rx} ry=${sh.ry}`);
    assert.ok(sh.angle >= 0 && sh.angle < 180, `angle=${sh.angle}`);
    assert.match(sh.color, /^#[0-9a-f]{6}$/);
    assert.ok(sh.alpha >= 0 && sh.alpha <= 1);
    const a = Math.round(sh.alpha * 255);
    const rgb = [1, 3, 5].map((i) => parseInt(sh.color.slice(i, i + 2), 16));
    const packed = (((a << 24) | (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]) >>> 0);
    assert.equal(sh.packed_color, packed, "packed_color 与 color/alpha 不一致");
  }
  // bbox 与 coverage 来自原图蒙版：黑圆盘必然在前景里
  assert.ok(out.bbox[0] <= 18 && out.bbox[1] <= 18 && out.bbox[2] >= 46 && out.bbox[3] >= 46, `bbox=${out.bbox}`);
  assert.ok(out.coverage > 0 && out.coverage <= 1);
  assert.equal(out.mask.length, W * H);
});

await test("光栅器角度约定：angle 是图像坐标下 rx 轴方向（与 Go primitive.RotateAbout 一致）", () => {
  const s = SE.create({ width: 64, height: 64, data: disc, numPrimitives: 1, seed: 1 });
  const { rasterizeStamp } = SE._internals;
  const spansOf = (angle) => {
    const n = rasterizeStamp(s, { cx: 32, cy: 32, rx: 12, ry: 2, angle });
    const rows = [];
    let widest = 0;
    for (let k = 0; k < n; k++) {
      rows.push(s.spans[k * 3]);
      widest = Math.max(widest, s.spans[k * 3 + 2] - s.spans[k * 3 + 1] + 1);
    }
    return { n, rows, widest, x0: s.spans[1], x1: s.spans[2] };
  };
  // angle = 0：rx 轴水平 → 只有少数几行、每行很宽
  const flat = spansOf(0);
  assert.ok(flat.n >= 3 && flat.n <= 5, `angle=0 行数 ${flat.n}`);
  assert.ok(flat.widest >= 20, `angle=0 最宽 ${flat.widest}`);
  assert.ok(Math.abs((flat.x0 + flat.x1) / 2 - 32) < 1.5, `angle=0 中心横坐标偏移 ${(flat.x0 + flat.x1) / 2}`);
  // angle = 90°：rx 轴竖直 → 行数多、每行很窄
  const tall = spansOf(Math.PI / 2);
  assert.ok(tall.n >= 20, `angle=90 行数 ${tall.n}`);
  assert.ok(tall.widest <= 6, `angle=90 最宽 ${tall.widest}`);
  // 中心必须被加回扫描线（曾因漏加把整行铺到左边界）
  assert.ok(tall.x0 >= 28 && tall.x1 <= 36, `angle=90 第二行范围 ${tall.x0}-${tall.x1}`);
});

await test("行笔方向：横条上的椭圆 rx 轴接近水平，竖条上的接近竖直", () => {
  const bar = (horizontal) => makeImage(W, H, (x, y) => {
    const on = horizontal ? Math.abs(y - 32) <= 2 : Math.abs(x - 32) <= 2;
    return on ? [30, 30, 30] : [245, 245, 245];
  });
  const near = (deg, target) => {
    const d = Math.abs(deg - target);
    return Math.min(d, 180 - d) <= 12;
  };
  for (const horizontal of [true, false]) {
    const { s } = runAll(bar(horizontal), 60);
    const dark = s.shapes.filter((st) => st.color[0] < 100);
    const elongated = dark.filter((st) => st.rx >= 2 * st.ry);
    const area = (st) => st.rx * st.ry;
    const total = elongated.reduce((sum, st) => sum + area(st), 0);
    const aligned = elongated.reduce((sum, st) => {
      const deg = (((st.angle * 180) / Math.PI) % 180 + 180) % 180;
      return sum + (near(deg, horizontal ? 0 : 90) ? area(st) : 0);
    }, 0);
    assert.ok(total > 0 && aligned >= 0.8 * total, `长笔方向错误，面积占比 ${aligned}/${total}`);
    assert.ok(SE.psnr(s) > 35, "横竖笔均应覆盖整条线");
  }
});

await test("拟合质量：黑圆盘图 80 枚可达 20 dB 以上，150 枚更好", () => {
  const a = runAll(disc, 80);
  const b = runAll(disc, 150);
  assert.ok(SE.psnr(a.s) > 20, `80 枚 PSNR=${SE.psnr(a.s).toFixed(2)}`);
  assert.ok(SE.psnr(b.s) > SE.psnr(a.s), "增加预算后 PSNR 应上升");
  const rgba = SE.canvasToRgba(b.s);
  assert.equal(rgba.length, W * H * 4);
  for (let i = 3; i < rgba.length; i += 4) assert.equal(rgba[i], 255, "不透明模式输出 alpha 应为 255");
});

await test("软笔触：不透明输入默认也解 alpha，关闭后回到实心椭圆", () => {
  const soft = runAll(disc, 80);
  const solid = runAll(disc, 80, { params: { softStrokes: false } });
  assert.ok(soft.s.shapes.some((st) => st.alpha < 0.999), "默认应出现半透明笔触");
  for (const st of solid.s.shapes) assert.equal(st.alpha, 1, "softStrokes:false 应保持实色");
  assert.ok(SE.psnr(soft.s) >= SE.psnr(solid.s) - 0.3, `软笔触不应明显变差 ${SE.psnr(soft.s).toFixed(2)} vs ${SE.psnr(solid.s).toFixed(2)}`);
  // 软笔触只是笔触自身半透明：合成结果仍是不透明图
  const rgba = SE.canvasToRgba(soft.s);
  for (let i = 3; i < rgba.length; i += 4) assert.equal(rgba[i], 255);
  // 目标定义不变：RGB 与实色模式逐像素一致（都合成到白底），软笔触只是多了恒为 255 的 alpha 目标
  assert.equal(soft.s.C, 4);
  assert.equal(solid.s.C, 3);
  for (let p = 0; p < W * H; p++) {
    for (let c = 0; c < 3; c++) assert.equal(soft.s.target[p * 4 + c], solid.s.target[p * 3 + c]);
    assert.equal(soft.s.target[p * 4 + 3], 255);
  }
});

await test("抗锯齿以像素中心取样，窄长画布上的旋转椭圆可覆盖全部扫描行", () => {
  const s = SE.create({ width: 3, height: 120, data: makeImage(3, 120, () => [20, 20, 20]), numPrimitives: 1 });
  const raster = SE._internals.rasterizeStamp;
  assert.equal(raster(s, { cx: 2.5, cy: 119.5, rx: 0.5, ry: 0.5, angle: 0 }), 1);
  assert.deepEqual(Array.from(s.spans.slice(0, 3)), [119, 2, 2]);
  assert.ok(Math.abs(s.coverage[359] - Math.PI / 4) < 0.06);
  assert.equal(raster(s, { cx: 1.5, cy: 60, rx: 50, ry: 1, angle: Math.PI / 2 }), 100);
});

await test("PNG 已经画满 alpha 的区域仍可修正颜色", () => {
  const s = SE.create({ width: W, height: H, data: makeImage(W, H, () => [230, 80, 30]), transparent: true, numPrimitives: 1 });
  // 模拟一笔已将背景画成不透明黑色，检查下一笔能在原位置改色。
  for (let p = 0; p < s.N; p++) {
    const i = p * 4;
    s.canvas.set([0, 0, 0, 255], i);
    s.diff.set([230, 80, 30, 0], i);
  }
  const stamp = { cx: 32, cy: 32, rx: 60, ry: 60, angle: 0 };
  assert.ok(SE._internals.applyStamp(s, stamp, true) > 0);
  const i = (32 * W + 32) * 4;
  assert.deepEqual(Array.from(s.canvas.subarray(i, i + 4)), [230, 80, 30, 255]);
});

await test("整段缓存：重叠落笔后重新评分，预测收益与实际误差下降一致", () => {
  const { applyStamp } = SE._internals;
  const width = 83, height = 47; // 每行起点与 16 像素缓存块错开
  const data = makeImage(width, height, (x, y) => [30 + x * 2, 40 + y * 3, 70, 125]);
  for (const transparent of [false, true]) {
    const s = SE.create({ width, height, data, transparent, numPrimitives: 2 });
    const first = { cx: 29, cy: 22, rx: 28, ry: 12, angle: 0.25 };
    const second = { cx: 48, cy: 25, rx: 34, ry: 14, angle: -0.35 };
    const error = () => s.diff.reduce((sum, d, i) =>
      sum + (i % s.C === 3 ? s.alphaWeight : 1) * d * d, 0);
    const before = applyStamp(s, second, false);
    assert.ok(applyStamp(s, first, true) > 0);
    const predicted = applyStamp(s, second, false);
    assert.ok(predicted > 0 && predicted !== before);
    const old = error();
    assert.equal(applyStamp(s, second, true), predicted);
    assert.ok(Math.abs(old - error() - predicted) < predicted * 1e-5);
  }
});

await test("成图精修：相同预算下改善交叠笔触，导出图元重绘后与报告误差一致", () => {
  const width = 83, height = 47;
  const data = makeImage(width, height, (x, y) => {
    const stripe = Math.abs(x * 0.35 + 8 - y) < 3.5, bar = Math.abs(x - 42) < 4;
    const color = stripe ? [248, 240, 255] : bar ? [20, 30, 60] : [50 + 2 * x, 170, 220 - 3 * y];
    const border = x < 3 || x >= width - 3 || y < 4 || y >= height - 4;
    return [...color, border ? 0 : stripe || bar ? 255 : 55 + 2 * x];
  });
  for (const mode of ["solid", "soft", "png"]) {
    const fit = (params, chunk) => {
      const s = SE.create({ width, height, data, numPrimitives: 96, seed: 1, transparent: mode === "png",
        params: { softStrokes: mode !== "solid", ...params } });
      SE.run(s, chunk);
      return s;
    };
    const plain = fit({ polishRounds: 0 }, 13);
    const s = fit({}, 1);
    assert.equal(s.kept, plain.kept);
    assert.ok(SE.psnr(s) > SE.psnr(plain) + 0.25, mode + " 精修应降低误差");
    // 只读导出的坐标和 8 位颜色，按底到顶合成，检查最终画布与统计值。
    const out = SE.finish(s);
    const pixels = new Float64Array(s.N * s.C).fill(s.transparent ? 127.5 : 255);
    if (s.C === 4) for (let i = 3; i < pixels.length; i += 4) pixels[i] = 0;
    for (const sh of out.shapes) {
      const rows = SE._internals.rasterizeStamp(s, { ...sh, angle: sh.angle * Math.PI / 180 });
      const q = sh.packed_color, source = [(q >>> 16) & 255, (q >>> 8) & 255, q & 255, 255];
      for (let k = 0; k < rows; k++) {
        const row = s.spans[3 * k] * width;
        for (let p = row + s.spans[3 * k + 1]; p <= row + s.spans[3 * k + 2]; p++) {
          const a = s.coverage[p] * (q >>> 24) / 255;
          for (let c = 0; c < s.C; c++) {
            const i = p * s.C + c;
            pixels[i] += a * (source[c] - pixels[i]);
          }
        }
      }
    }
    let sq = 0, drift = 0;
    for (let i = 0; i < pixels.length; i++) {
      sq += (i % s.C === 3 ? s.alphaWeight : 1) * (s.target[i] - pixels[i]) ** 2;
      drift += (s.canvas[i] - pixels[i]) ** 2;
    }
    // finish 会把位置、半轴和角度四舍五入至小数点后四位。
    assert.ok(Math.sqrt(drift / pixels.length) < 0.1, mode + " 重绘偏差过大");
    assert.ok(Math.abs(sq / (s.N * 3) - out.mse) < out.mse * 0.005, mode + " MSE 不一致");
  }
});

await test("PNG 细缝：多笔抗锯齿边缘叠加在透明像素上的 alpha 不超过一级", () => {
  const data = makeImage(W, H, (x, y) => {
    const v = (x + y) * 2;
    return [v, 99 + Math.sin(v / 35) * 90, 134, x % 10 === 0 ? 0 : y > H / 2 ? 255 : 25];
  });
  const { s } = runAll(data, 100, { transparent: true, seed: 3 });
  for (let i = 3; i < data.length; i += 4) {
    const slack = data[i] === 0 ? 1 : SE.DEFAULTS.alphaSlack;
    assert.ok(s.canvas[i] <= data[i] + slack + 1e-4, `alpha 超限 ${data[i]} → ${s.canvas[i]}`);
  }
});

await test("半透明阴影与实心字共存时，黑白底均还原，叠印受逐像素 alpha 上限约束", () => {
  const pixels = makeImage(W, H, (x, y) => {
    if (x < 5 || x > 58 || y < 8 || y > 55) return [0, 0, 0, 0];
    if ((x > 13 && x < 19 || x > 44 && x < 50) && y > 15 && y < 49) return [246, 250, 255, 255];
    return [80, 145, 190, 30 + Math.round(30 * (x - 5) / 53)];
  });
  const { s } = runAll(pixels, 160, { transparent: true });
  const rgba = SE.canvasToRgba(s);
  for (let i = 3; i < rgba.length; i += 4) {
    if (pixels[i] === 0) assert.ok(rgba[i] <= 1);
    else assert.ok(rgba[i] <= pixels[i] + SE.DEFAULTS.alphaSlack);
  }
  for (const matte of [0, 255]) {
    let error = 0;
    for (let p = 0; p < W * H; p++) {
      const i = 4 * p;
      for (let c = 0; c < 3; c++) {
        const d = (pixels[i + c] - matte) * pixels[i + 3] / 255 -
          (rgba[i + c] - matte) * rgba[i + 3] / 255;
        error += d * d;
      }
    }
    const measured = 10 * Math.log10(255 ** 2 * 3 * W * H / error);
    assert.ok(measured > 30, `底色 ${matte} 的 PSNR 为 ${measured}`);
    assert.ok(Math.abs(measured - SE.psnrOnBackground(s, matte)) < 0.25);
  }
});

await test("PNG 模式：在预乘空间拟合，透明区域保持透明、半透明圆盘的不透明度被还原", () => {
  const data = makeImage(W, H, (x, y) => {
    const dx = x - 32;
    const dy = y - 32;
    if (dx * dx + dy * dy < 16 * 16) return [200, 40, 40, 128];
    return [0, 0, 0, 0];
  });
  const { s, out } = runAll(data, 80, { transparent: true });
  for (const sh of out.shapes) assert.ok(sh.alpha > 0 && sh.alpha <= 1);
  const rgba = SE.canvasToRgba(s);
  let centerAlpha = 0;
  let cornerAlpha = 0;
  let centerR = 0;
  for (let y = 28; y < 36; y++) {
    for (let x = 28; x < 36; x++) {
      const o = (y * W + x) * 4;
      centerAlpha += rgba[o + 3];
      centerR += rgba[o];
    }
  }
  for (let y = 0; y < 6; y++) for (let x = 0; x < 6; x++) cornerAlpha += rgba[(y * W + x) * 4 + 3];
  const n = 64;
  assert.ok(centerAlpha / n > 90, `圆盘中心平均 alpha ${(centerAlpha / n).toFixed(0)}（应接近 128）`);
  assert.ok(Math.abs(centerR / n - 200) < 45, `圆盘中心平均 R ${(centerR / n).toFixed(0)}（应接近 200）`);
  assert.equal(cornerAlpha, 0, "透明角落不应被涂上任何东西");
  const white = SE.psnrOnWhite(s);
  assert.ok(white > 25, `透明任务白底 PSNR ${white.toFixed(1)}`);
});

await test("finish 缩放：按原图分辨率放大坐标与半轴，bbox 不越界", () => {
  const { out } = runAll(disc, 30, { fullW: W * 2, fullH: H * 2 });
  const half = runAll(disc, 30).out.shapes;
  assert.equal(half.length, out.shapes.length);
  out.shapes.forEach((sh, i) => {
    assert.ok(Math.abs(sh.cx - half[i].cx * 2) < 0.01, `cx 缩放 ${half[i].cx} → ${sh.cx}`);
    assert.ok(Math.abs(sh.rx - half[i].rx * 2) < 0.01, `rx 缩放 ${half[i].rx} → ${sh.rx}`);
    assert.equal(sh.angle, half[i].angle, "角度不随缩放变化");
    assert.ok(sh.cx >= 0 && sh.cx <= W * 2 && sh.cy >= 0 && sh.cy <= H * 2);
    assert.ok(sh.rx >= 0.5 && sh.ry >= 0.5);
  });
  assert.ok(out.bbox[2] <= W * 2 && out.bbox[3] <= H * 2);
  assert.ok(out.bbox[2] - out.bbox[0] >= 56, "放大后 bbox 应约为原来的两倍");
});

await test("参数覆盖：params 能关闭精修（结果不同且 PSNR 更低），非法 numPrimitives 被钳到 1", () => {
  const withRefine = runAll(disc, 30).out.shapes;
  const noRefine = runAll(disc, 30, { params: { refineRounds: 0 } }).out.shapes;
  assert.notEqual(JSON.stringify(noRefine), JSON.stringify(withRefine), "关闭精修后结果应不同");
  // 精修让每枚椭圆消掉更多误差：同预算下 PSNR 应更高
  assert.ok(SE.psnr(runAll(disc, 30).s) > SE.psnr(runAll(disc, 30, { params: { refineRounds: 0 } }).s));
  const tiny = SE.create({ width: W, height: H, data: disc, numPrimitives: 0, seed: 1 });
  assert.equal(tiny.total, 1);
  SE.run(tiny, 100);
  assert.equal(tiny.shapes.length, 1);
});

await test("Worker 协议冒烟：fit → progress* → done{json, mask}，错误时回 error", async () => {
  const messages = [];
  globalThis.self = globalThis;
  globalThis.importScripts = (p) => {
    assert.equal(p, "/web/stroke_engine.js");
    globalThis.StrokeEngine = SE;
  };
  globalThis.postMessage = (msg) => messages.push(msg);
  require(path.join(here, "web", "stroke_worker.js"));
  assert.equal(typeof self.onmessage, "function");
  // 消息处理是同步的，直接调用
  self.onmessage({
    data: {
      type: "fit",
      config: { work_w: W, work_h: H, full_w: W, full_h: H, num_primitives: 20, transparent: false, mask_threshold: 127, seed: 3 },
      rgba: disc.slice(),
    },
  });
  const done = messages[messages.length - 1];
  assert.equal(done.type, "done");
  assert.ok(messages.filter((m) => m.type === "progress").length >= 1);
  const parsed = JSON.parse(done.json);
  assert.equal(parsed.shapes.length, 20);
  assert.ok(parsed.stats.psnr > 0);
  assert.equal(parsed.stats.psnr_black, undefined);
  assert.ok(done.mask instanceof Uint8Array && done.mask.length === W * H);
  assert.ok(parsed.layers.length >= 1 && parsed.layers.every((l) => typeof l.kept === "number"));
  self.onmessage({ data: {
    type: "fit",
    config: { work_w: W, work_h: H, num_primitives: 20, transparent: true, seed: 0 },
    rgba: makeImage(W, H, (x, y) => [100, 145, 190, (x + 3 * y) % 256]),
  } });
  const transparent = JSON.parse(messages.at(-1).json);
  assert.ok(Number.isFinite(transparent.stats.psnr) && Number.isFinite(transparent.stats.psnr_black));
  self.onmessage({ data: { type: "fit", config: { work_w: W, work_h: H } } });
  assert.equal(messages.at(-1).type, "error");
  delete globalThis.self;
  delete globalThis.importScripts;
  delete globalThis.postMessage;
});

console.log(`\n${passed} 项通过${process.exitCode ? "，存在失败" : ""}`);
