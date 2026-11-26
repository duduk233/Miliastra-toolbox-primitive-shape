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
  const s = SE.create({ width: W, height: H, data, numPrimitives: num, seed: options.seed || 1, transparent: Boolean(options.transparent), params: options.params });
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
  // 随机源只在方向不可信的平坦区才会用到；这张图到处方向明确，所以 seed 不影响结果、分块大小也不影响
  const c = runAll(disc, 60, { seed: 7, chunk: 1 }).out.shapes;
  assert.equal(JSON.stringify(a), JSON.stringify(c));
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
    assert.ok(dark.length >= 10, `深色椭圆太少（${dark.length}）`);
    const degs = dark.map((st) => ((st.angle * 180) / Math.PI) % 180);
    const ok = degs.filter((d) => near(d, horizontal ? 0 : 90)).length;
    assert.ok(ok >= dark.length * 0.6, `${horizontal ? "横" : "竖"}条上方向正确的椭圆只有 ${ok}/${dark.length}`);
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
  // 白底口径：不透明任务两者相同；透明任务按合成到白底后的 RGB 计算，数字应明显高于 4 通道口径
  const white = SE.psnrOnWhite(s);
  assert.ok(white > 25, `透明任务白底 PSNR ${white.toFixed(1)}（应明显高于引擎 4 通道口径 ${SE.psnr(s).toFixed(1)}）`);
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
  const listeners = {};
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
  delete globalThis.self;
  delete globalThis.importScripts;
  delete globalThis.postMessage;
  void listeners;
  const done = messages[messages.length - 1];
  assert.equal(done.type, "done");
  assert.ok(messages.filter((m) => m.type === "progress").length >= 1);
  const parsed = JSON.parse(done.json);
  assert.equal(parsed.shapes.length, 20);
  assert.ok(parsed.stats.psnr > 0);
  assert.ok(done.mask instanceof Uint8Array && done.mask.length === W * H);
  assert.ok(parsed.layers.length >= 1 && parsed.layers.every((l) => typeof l.kept === "number"));
});

console.log(`\n${passed} 项通过${process.exitCode ? "，存在失败" : ""}`);
