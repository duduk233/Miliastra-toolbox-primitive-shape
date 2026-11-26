# 技术方案

Shaper 是一个**图片素材组拟合工具**：把一张图片用基础图元（圆形/椭圆、矩形、三角形）在
前景区域内迭代拟合，产出可直接导入千星奇域的**图片素材组 GIA**、**Lua 客户端绘制脚本**，
以及可继续编辑的 **JSON / CSS / SVG / PNG**。

---

## 使用方式

### 安装依赖

```bash
pip install -r requirements.txt
```

### 运行

```bash
python server.py                                        # Web 界面
python server.py --cli --input demo.png --output o.gia  # CLI 直接导出 GIA
python server.py --cli --input demo.png --export lua --output o.lua
```

---

## 依赖

| 库 | 用途 |
|----|------|
| `opencv-python` | 图像读写、Mask 提取、预览渲染 |
| `numpy` | 数值计算、向量运算 |
| `flask` | Web 服务 |

---

## 文件结构

```
├── server.py               # Flask Web 服务器 + 前端 HTML 模板 + CLI
├── shaper_core.py          # 图片处理核心 API（含目标分辨率重定标）
├── fill_shaper.py          # 填充模式引擎（随机优化拟合 + extract_mask）
├── primitive_backend.py    # Go primitive 后端（图元搜索、alpha 软权重）
├── lua_export.py           # 拟合结果 -> Lua 客户端绘制脚本（PALETTE/ELEMENTS）
├── gia_lua.py              # 素材组 GIA -> Lua 客户端绘制脚本（ROOT/ELEMENTS）
├── build_pyc.py            # 编译 .pyc 脚本
├── web/
│   ├── upload.js           # 上传页面前端逻辑
│   ├── local_fit.js        # 本地模式（WASM / 笔触式）客户端
│   ├── stroke_engine.js    # 笔触式拟合引擎（纯 JavaScript）
│   ├── stroke_worker.js    # 笔触式 Web Worker
│   ├── app.js              # 结果页面交互逻辑
│   ├── style.css           # 全局样式
│   └── wasm/               # WASM 产物、Go JS 桥、拟合 Worker
├── gia/
│   ├── json_to_gia.py      # JSON -> GIA 文件转换（构建器源码，本地不入库）
│   ├── json_to_gia.pyc     # 上面源码的编译产物（入库）
│   ├── image_template.gia  # GIA 模板
│   ├── convert_to_classic.py   # 超限模式 GIA -> 经典模式 GIA
│   └── convert_to_overlimit.py # 经典模式 GIA -> 超限模式 GIA
├── win/                    # Windows 打包配置
├── wasm/                   # primitive WASM 的 Go 入口
└── demo/                   # 测试图片与结果
```

---
## 填充模式 (Fill Mode)

填充模式是当前唯一的拟合方式，使用 `fill_shaper.py`（配合 `primitive_backend.py` 调用 Go 版 primitive 做图元搜索）实现基于蒙版/软权重的图元拟合。

> 历史说明：早期版本还提供「装饰物拟合（轮廓模式）」——沿轮廓路径行走排列图元（引擎为 `final_shaper.py`）。
> 该模式已整块移除，需要时请从 git 历史查阅对应实现与文档。

填充模式是 V2 新增的核心功能，使用 `fill_shaper.py` 实现基于蒙版/软权重的图元拟合，替代了之前依赖 Go 版 primitive 的方案。

### 核心算法

填充模式采用**迭代随机优化**（类似 Hill Climbing）：

1. **误差图采样**：计算当前画布与目标图片的误差，按误差权重随机选取焦点位置
2. **候选生成**：在焦点附近随机生成多个候选图元（位置、大小、旋转）
3. **颜色求解**：对每个候选，用加权最小二乘法求解最优颜色
4. **评分**：计算 `delta = Σ(new_error² - old_error²) × weight + spill_penalty × 溢出面积`
5. **爬山优化**：对最优候选做 48 轮随机扰动，保留最优改进
6. **画布更新**：将最优图元合成到画布上

### 浏览器端笔触式算法（Stroke Engine）

本地模式除经典 WASM 外，另有纯 JavaScript 实现的**笔触式**拟合（`web/stroke_engine.js`，Hertzmann 式 painterly rendering 的变体）。它不做随机撒点，而是像画家一样由粗到细地作画：

1. **分层**：按笔触半宽 `w` 分层，`wMax = clamp(短边/6, 12, 40)`，逐层除以 1.7 收窄到 1.5 像素
2. **选点**：误差图 `E = Σ_c blur_σ(target − canvas)²`（σ = w/2，三次盒式模糊近似高斯；粗层在缩小的小图上计算）取未屏蔽位置的最大值
3. **行笔**：用结构张量方向场沿等照度线（垂直于颜色梯度）向两侧走，受转角、颜色突变、低误差「平静区」约束停笔
4. **落笔**：沿路径按 1.6 倍笔宽的间距排列细长椭圆（长轴 1.6 倍笔宽，首尾正好相接，腰部收窄约 13% 但不会看出锯齿），每个落笔点在若干横向候选（骑线 / ±0.5w / ±1w 贴边）里取误差下降最多者
5. **精修**：对每枚椭圆做坐标下降（短轴、长轴、角度、中心，3 轮步长减半），使其消掉的误差最大
6. **保留**：颜色 = 覆盖区域目标均值（平方误差最优的常数色）；每像素误差下降量超过阈值才保留并计入预算。粗层额外要求消掉覆盖区域 ≥50% 的误差（铺底色规则），避免在已画对的区域乱涂
7. **换层**：单调阶梯——本层画到无值得画（误差峰值低于 `stopError`，或连续 32 笔全部被否决）才进入下一层

PNG 透明模式在预乘空间拟合，且与不透明模式有两处结构差异。其一，alpha **不能**取覆盖区域的平均值：透明画布上的不透明度只增不减（source-over），取均值会让密集处层层叠加、越过目标（demo 字形 143 → 176），所以每枚椭圆解的是「还差多少不透明度」——`a = Σ w_p·(t_a − c_a)/(255 − c_a) / Σ w_p`，权重 `w_p = 255 − c_a`，颜色再用预乘最小二乘解 `(t − c·(1−a))/a`。其二，涂到完全透明区域的代价（`Σ (a·255)²`）单独计费，要求不超过本枚椭圆收益的 `spillShare`（默认 0，即椭圆必须落进不透明区域）：外溢的 alpha 永远擦不掉，允许 15% 外溢时环形图案的孔洞会被整个糊住（白底 PSNR 27.7 → 21.0 dB）。输入必须是直通 RGBA——`prepareTarget` 那套「预合成白底 + floor/gamma 压缩 alpha」是给 Go primitive 调的，笔触引擎内部会自己预乘，套用等于合成两遍（29.8 → 25.7 dB）。透明任务的 `stats.psnr` 用「合成到白底比 RGB」的口径（`psnrOnWhite`），引擎内部的 4 通道预乘口径会低到 14 dB，不适合展示。

输出与 WASM 同格式（`circle` = 椭圆，像素坐标，`angle` 为图像坐标下 rx 轴方向的度数），因此结果组装、寄存、结果页与 GIA/Lua/JSON 导出全部复用；云端没有该实现，结果页对笔触式任务禁用「重新处理」。

**定位与局限**：这是一个贪心算法——用图像梯度估计局部纹理朝向，让长椭圆顺着纹理落笔，由粗到细逐层试画，只保留最能降低局部颜色误差的笔。它不是《形衍九章》的实现。它能保住不少油画纹理，但判据只有「这里的颜色够不够像」，不会想到「一张有缺口的毛笔圈，就能交代半个旋涡」这种一笔带出结构的画法。

### 软权重 (Coverage Weights)

V2 的核心改进是引入了**软权重**机制：

- **蒙版模式**（JPG 输入）：`coverage_weights = mask`（0 或 1 的硬权重）
- **PNG 模式**：`coverage_weights = alpha / 255`（0~1 的软权重）

软权重使得：
- 颜色求解时，半透明区域的像素权重较低，不会过度拟合边缘
- 评分时，图元溢出到权重为 0 的区域会受到 `spill_penalty` 惩罚
- 渲染输出时，背景区域保持透明

### PNG 透明模式

启用 `enable_png_mode` 后：
- 不使用二值蒙版，直接用 alpha 通道作为软权重
- 渲染输出为 RGBA，背景区域 alpha=0
- 图元 alpha 会根据所在位置的 alpha 权重自动调整
- 适合需要保持透明背景的场景（如游戏素材）

### 图元类型

| 类型 | 参数 | 光栅化 |
|------|------|--------|
| Circle | cx, cy, rx, ry, angle | 抗锯齿椭圆 |
| Rect | cx, cy, hw, hh, angle | 抗锯齿旋转矩形 |
| Triangle | cx, cy, size, angle | 抗锯齿等边三角形 |

所有图元的光栅化都使用**亚像素抗锯齿**：边缘像素的 alpha 值按距离平滑过渡，避免锯齿。

### 输出格式

填充模式输出的每个图元包含：

```jsonc
{
  "type": "circle",         // circle | rect | triangle
  "cx": 123.4,              // 中心 x 坐标
  "cy": 56.7,               // 中心 y 坐标
  "rx": 8.5,                // 椭圆 x 半轴 / 矩形半宽
  "ry": 6.2,                // 椭圆 y 半轴 / 矩形半高
  "angle": 15.0,            // 旋转角度（度）
  "color": "#ff8040",       // BGR 转 HEX 颜色
  "alpha": 0.85,            // 拟合 alpha（已缩放）
  "packed_color": 0xD9FF8040  // ARGB 打包颜色
}
```

### 配置参数

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `num_primitives` | 400 | 拟合图元数量 |
| `candidates` | 24 | 每轮候选数量 |
| `hill_climb_iter` | 48 | 爬山优化迭代次数 |
| `min_size` | 自动 | 最小图元尺寸（像素） |
| `max_size` | 自动 | 最大图元尺寸（像素） |
| `min_mask_coverage` | 0.55/0.12 | 最低蒙版覆盖率（蒙版/PNG 模式） |
| `spill_penalty` | 10000/12000 | 溢出惩罚系数 |
| `alpha_range` | (0.15, 1.0) | 图元透明度范围 |
| `allowed_types` | ["circle"] | 允许的图元类型 |

---

## Lua 导出（客户端绘制脚本）

把拟合结果或已有素材组转成可直接挂进游戏的客户端脚本，两条通路共用同一份客户端运行时（`OnStart` 绘制、`OnDestroy` 清理、重复进入先清理再重建）：

| 源 | 生成器 | 版式 | 写入内容 |
|------|--------|------|----------|
| 拟合结果 | `lua_export.py` | `PALETTE` + `ELEMENTS`（8 字段） | 调色板去重后写 `{kind, cx, cy, w, h, rotZ, colorIndex, alpha[, rotX, rotY]}`（X/Y 旋转非零时追加）；矩形 / 圆形 / 三角形对应静态图片 `100001` / `100002` / `100003` |
| 素材组 GIA | `gia_lua.py` | `ROOT` + `ELEMENTS`（18 字段） | 逐图片资产写 18 字段（图片资产、位置、尺寸、pivot、anchor、scale、rotZ、RGBA），X/Y 旋转非零时追加 `rotX, rotY`，保留素材组布局 |

坐标约定：以原图左下角为原点，X 向右、Y 向上，单位为原图像素，运行时再乘 `BASE_SCALE` 或画布自适应缩放。三角形轴心取质心 `(0.5, 1/3)`，其余形状取中心。

脚本头部自带使用说明：`IMAGE_PREFAB_ID` 必填为「仅存为模板」图片控件的**控件模板索引 ID**（不是图片资产 ID），脚本挂到专用空客户端容器节点后在 `OnStart` 绘制；每个图元实例化一个控件，控件容量与真机显示需在运行预览和真机确认。

---

## 感谢

https://github.com/script-1024/genshin-miliastra-file-format
