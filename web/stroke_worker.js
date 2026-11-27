/* 笔触式拟合 Worker：加载纯 JS 引擎，接收直通 RGBA，分块推进并上报进度。
 *
 * 消息协议（与 wasm/fit_worker.js 风格一致）：
 *   入  { type: "fit", config: { work_w, work_h, full_w, full_h, num_primitives, transparent,
 *                                mask_threshold, seed, params? }, rgba: Uint8ClampedArray }
 *   出  { type: "progress", done, total, layer }
 *       { type: "done", json: string, mask: Uint8Array }   json 内含 shapes/bbox/coverage/stats/layers
 *       { type: "error", message }
 */
importScripts("/web/stroke_engine.js");

self.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type !== "fit") return;
  const engine = self.StrokeEngine;
  if (!engine) {
    self.postMessage({ type: "error", message: "笔触式引擎未加载" });
    return;
  }
  const config = msg.config || {};
  try {
    const startedAt = Date.now();
    const rgba = msg.rgba;
    const session = engine.create({
      width: config.work_w,
      height: config.work_h,
      data: rgba,
      transparent: Boolean(config.transparent),
      numPrimitives: Math.max(1, Number(config.num_primitives) | 0),
      maskThreshold: config.mask_threshold,
      seed: config.seed,
      params: config.params,
    });
    const total = session.total;
    // 每块最多新增 total/100 枚（至少 4 枚）：进度条够平滑，消息量又不多
    const chunk = Math.max(4, Math.ceil(total / 100));
    for (;;) {
      const res = engine.step(session, chunk);
      self.postMessage({ type: "progress", done: res.done, total: res.total, layer: res.layer });
      if (res.finished) break;
    }
    const out = engine.finish(session, config.full_w, config.full_h);
    const mask = out.mask;
    delete out.mask;
    const score = (background) => {
      const db = engine.psnrOnBackground(session, background);
      return Number.isFinite(db) ? Math.round(db * 100) / 100 : null;
    };
    out.stats = {
      psnr: score(255),
      elapsed_ms: Date.now() - startedAt,
      work_w: session.W,
      work_h: session.H,
    };
    if (session.transparent) out.stats.psnr_black = score(0);
    self.postMessage({ type: "done", json: JSON.stringify(out), mask: mask }, [mask.buffer]);
  } catch (error) {
    self.postMessage({ type: "error", message: (error && error.message) || String(error) });
  }
};
