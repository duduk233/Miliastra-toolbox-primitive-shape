# 千星奇域图片拟合工具 (Shaper)

图片拟合工具，用基础图元（椭圆/矩形/三角形）在图片前景区域内拟合，导出为素材组 GIA（超限/经典）、客户端「容器节点」模板 GIA、Lua 客户端绘制脚本、JSON/CSS/SVG/PNG。

## 目录结构

```
├── server.py                 # Flask Web 服务器 + HTML 模板（单文件 ~1300 行）
├── shaper_core.py            # 核心 API 入口（含目标分辨率重定标）
├── fill_shaper.py            # 填充模式引擎 — 随机优化拟合（蒙版/软权重）
├── primitive_backend.py      # Go primitive 后端封装（图元搜索 + alpha 软权重）
├── lua_export.py             # 拟合结果 → 客户端 Lua 绘制脚本（PALETTE/ELEMENTS 版式，含使用说明头）
├── gia_lua.py                # 素材组 GIA → 客户端 Lua 绘制脚本（ROOT/ELEMENTS 版式）
├── client_ui_export.py       # 拟合结果 → 客户端「容器节点」模板 GIA（纯 Python）
├── build_pyc.py              # 编译 .pyc 脚本（将 .py 编译部署用）
├── requirements.txt          # Python 依赖
├── Dockerfile                # Docker 部署
├── AGENTS.md                 # 本文件
├── README.md                 # 项目简介
├── tech.md                   # 核心技术方案与算法详解
├── user_guide.md             # 用户使用指南
├── dev.md                    # 开发指南
│
├── wasm/
│   ├── main.go               # Go→WASM 封装（本地模式拟合引擎，复刻后端流程）
│   ├── go.mod                # 独立 module（replace 指向 third_party/primitive）
│   └── test_node.mjs         # Node 冒烟测试
│
├── test_stroke_engine.mjs   # 笔触式引擎 + Worker 协议的 Node 测试（node test_stroke_engine.mjs）
│
├── web/
│   ├── upload.js             # 上传页逻辑 + 本地模式
│   ├── local_fit.js          # 本地模式客户端（预处理、结果组装、/register_result）
│   ├── stroke_engine.js      # 笔触式拟合引擎（纯 JS，无 DOM/WASM；UMD，可在 Node 里 require）
│   ├── stroke_worker.js      # 笔触式 Web Worker（fit/progress/done 协议）
│   ├── app.js                # 结果页 Canvas 交互
│   ├── style.css             # 全局样式
│   ├── wasm/
│   │   ├── primitive.wasm    # WASM 编译产物（GOOS=js GOARCH=wasm，~4.4MB）
│   │   ├── wasm_exec.js      # Go 官方 JS 桥（随 Go 版本分发，勿手改）
│   │   └── fit_worker.js     # Web Worker（加载 WASM、进度上报）
│   └── README.md             # Web 服务说明
│
├── gia/
│   ├── json_to_gia.pyc       # JSON→GIA 转换（仅 .pyc 发布，源码不便开源）
│   ├── convert_to_classic.py # 超限→经典 GIA 转换
│   ├── convert_to_overlimit.py # 经典→超限 GIA 转换
│   ├── template.gia          # GIA 模板文件
│   └── image_template.gia    # 图片 GIA 模板
│
├── win/
│   ├── app_desktop.py        # pywebview 桌面应用入口
│   ├── build_windows.bat     # Windows 打包脚本
│   ├── requirements.txt      # 桌面应用依赖
│   └── shaper.spec           # PyInstaller 配置
│
├── tools/
│   └── primitive.exe         # Go primitive 可执行文件（Windows）
│
├── demo/                     # 测试图片和结果
└── third_party/              # 第三方代码
```

## 技术栈

- **后端**: Python 3.13+, Flask, OpenCV, NumPy, Shapely, SciPy

- **前端**: 原生 JS + CSS（无框架）, Canvas 2D

- **部署**: Flask 内嵌 HTML 模板（MPA 架构，无前后端分离）

- **桌面**: pywebview (Windows WebView2)

## 核心模式

只有一种拟合方式：填充模式。用 `fill_shaper.py` + Go primitive 后端在前景区域内做随机优化 + 爬山搜索，图元支持圆形（椭圆）、矩形、三角形。

> 历史上的「轮廓 / 装饰物拟合」模式（`final_shaper.py`，沿轮廓路径行走）已整块移除。

## 导出格式

| 导出                      | 入口                                       | 说明                                    |
| ----------------------- | ---------------------------------------- | ------------------------------------- |
| GIA（超限 / 经典）           | 结果页按钮 / CLI `--export gia --gia-mode`   | 素材组资产，`json_to_gia.pyc` 生成             |
| 客户端「容器节点」模板 GIA     | 结果页按钮 / CLI `--export container-node`  | `client_ui_export.py`，图元为容器下的图片子控件，无需 Lua |
| Lua 客户端绘制脚本            | 结果页按钮 / CLI `--export lua`              | `lua_export.py` 生成，见下                     |
| JSON / CSS / SVG / PNG  | 结果页按钮                                    | JSON、CSS 可复制；供继续编辑或存档预览               |
| 素材组 GIA → Lua          | 上传页「GIA模式转换」选 `gia_to_lua`            | `gia_lua.py` 生成，保留素材组图片资产与布局          |
| GIA 超限 ↔ 经典            | 上传页「GIA模式转换」                            | 仅改文件头模式字段                             |

前端三种导出（`web/app.js`）都要能被 **editor-webui** 直接吃下，改一处要连带改另一处：

- **CSS**：`.shaper-container` 除宽高外还输出画布声明 `-miliastra-canvas-size: WxH` 与 `-miliastra-canvas-fit: lock`。图元拟合结果会合法越界（不透明图会补一个比画布大 8px 的白色背景矩形），缺这两行时导入方会按围盒放大画布并整体平移所有图元。
- **JSON**：输出编辑器场景文档 `{ canvas, elements, meta, shaper }`——`elements` 是扁平字段（`id` 为**唯一字符串**，`x/y` 为中心、`rotation` 为度、**逆时针为正**），数组按底 → 顶排列（`zIndex` 同增）；编辑器契约要 `canvas` 才不自动拟合；拟合工具的原始元数据（`origin`/`image_size`/`config`/`mask`）放在编辑器会忽略的 `shaper` 键里。角度符号是这里最容易错的地方：编辑器场景 `rotation` 是**逆时针**为正（等于模型的 `rotation.z`），CSS / SVG 的 `rotate()` 是**顺时针**为正（等于 `-rotation.z`），前者用 `elementSceneRotationDeg()`、后者用 `elementRotationDeg()`，两个函数不可混用。
- **SVG**：`viewBox` 即画布尺寸，本身就是自带尺寸的格式。

`.shaper-container` / 场景 `canvas` 里的尺寸一律等于**导出图尺寸**；`elementBoxPx()` / `elementAlphaValue()` 是 CSS 与 JSON 共用的一套换算，不要各写一份（**角度是唯一例外**：符号约定不同，见上）。

Lua 导出复用同一套客户端运行时：每个图元实例化一个图片控件，矩形/圆形/三角形对应静态图片 `100001`/`100002`/`100003`。脚本头部自带使用说明（`IMAGE_PREFAB_ID` 必填为「仅存为模板」图片控件的**控件模板索引 ID**，非图片资产 ID；挂到专用空客户端容器节点，`OnStart` 绘制，勿移到 `OnInit`，`OnDestroy` 自动清理）。

客户端「容器节点」导出根资产必须是 `UIControlTemplate(70)`，容器槽 68/91、preset=25、中心锚点及导出图宽高，图片后代是 `UIControl(15)` 附件；**不是服务端「客户端控件容器」**，禁止生成 `UIControlGroup(21)` 包装层、preset=24 或 62/82 根引用槽。客户端 sibling **底→顶**写入，保持输入顺序，不反转；所选原点对齐容器中心，尺寸还原为导出图像素，三角形轴心 `(0.5, 1/3)`，四端同步。矩形裁剪使用透明遮罩图片父控件；根/新建子控件都登记独立 Info.index，不能按图片类型共号。`--gia-mode` 不适用于客户端模板。测试见 `test_client_ui_export.py`，独立 ugc-tool 编解码测试用 `UGC_GIA_CODEC` 环境变量启用。

## 路由架构

| 路由                      | 说明                               |
| ----------------------- | -------------------------------- |
| `GET /`                 | 上传页（三栏布局）                        |
| `POST /submit`          | 提交处理，302 → 状态页                   |
| `POST /register_result` | 寄存本地（WASM）拟合结果，返回 task\_id 复用结果页 |
| `POST /register_image/<tid>` | 源图补传（best-effort，失败可忽略）          |
| `GET /task_image/<tid>` | 取任务源图（结果页底图预览）                   |
| `GET /status/<tid>`     | 轮询处理状态                           |
| `GET /result/<tid>`     | 结果页（Canvas 渲染 + 导出）              |
| `POST /retry/<tid>`     | 结果页改参重跑                          |
| `GET /download_overlimit_gia/<tid>` / `GET /download_classic_gia/<tid>` | 导出 GIA |
| `GET /download_lua/<tid>` | 导出 Lua 客户端绘制脚本                    |
| `GET /download_container_node_gia/<tid>` | 导出客户端「容器节点」模板 GIA     |
| `POST /convert_gia_mode` | GIA 超限↔经典互转 / 素材组 GIA → Lua      |

## 本地模式（WebAssembly）

- 「本地模式」开关在上传页顶部；仅支持填充模式，单图处理后跳转结果页

- `LOCAL_ONLY=1`（默认关）时上传页开关锁定本地模式，`/submit` 与 `/retry` 的云端拟合返回 403，`DEFAULT_FIT_MODE` 强制为 `local`

- 拟合引擎 = `third_party/primitive` 编译的 WASM（与云端同一算法），在 Web Worker 中运行

- 多核：Go js/wasm 单线程（GOMAXPROCS=1），多核 = 多 WASM 实例。**单图并行**采用与云端 `primitive -j N` 相同的 Step 内候选并行（`wasm/main.go` 分步 API：init/state/search/apply/finish；`web/local_fit.js` 的 `runDistributed` 编排，每 Step 各实例搜索候选、主实例应用最优），池大小 = hardwareConcurrency（逻辑核数，实测 M2 8 核 \~3.8x 提速）

- 重新构建：`cd wasm && GOOS=js GOARCH=wasm go build -ldflags="-s -w" -o ../web/wasm/primitive.wasm .`（需 Go ≥ 1.25，`wasm_exec.js` 必须与编译版本一致）

- 本地结果经 `web/local_fit.js` 组装成与后端一致的结构后 POST `/register_result`，结果页与导出链路完全复用

### 本地算法切换：经典（WASM）/ 笔触式（JS）

- 本地模式卡片里有「经典 / 笔触式」分段按钮（`#algorithmToggle`，`localStorage: shaper.algorithm`）；云端模式隐藏且强制 `algorithm: "wasm"`（云端没有笔触式实现）
- **笔触式** = `web/stroke_engine.js`，纯 JavaScript、单 Worker、不用加载 WASM。Hertzmann 式过程：由粗到细按笔宽分层（`wMax = clamp(短边/6, 12, 40)`，逐层 ÷1.7 到 1.5），每笔落在该尺度误差图最大处，用结构张量方向场沿等照度线行笔，笔触 = 沿路径排列的细长椭圆，颜色取覆盖区域目标均值（平方误差最优常数色），再对每枚椭圆做坐标下降精修（`refineStamp`：短轴/长轴/角度/中心）。只有确实降低误差的椭圆才保留并计入预算
- 换层是**单调阶梯**：每层画到无值得画（误差峰值 ≤ `stopError` 或连续 32 笔被否决）再进下一层，不设预算比例上限。粗层的保留条件多了「消掉覆盖区域 ≥50% 误差」（`coarseKeep*`，铺底色规则）
- 只输出 `circle`（椭圆），与 WASM 同格式：像素坐标、`angle` 为图像坐标下 rx 轴方向（度）、`packed_color = a<<24|r<<16|g<<8|b`；`local_fit.resultsToElements` 取负得到编辑器逆时针角。**不要**改 `web/stroke_engine.js` 的角度约定——编辑器侧逆时针为正的约定见 commit `da2cd9e`
- **方向场是倍角表示**：`(orientX, orientY) = c·(cos2θ, sin2θ)`，取行笔方向时必须先用半角公式还原 `(cosθ, sinθ)` 再旋转 90°（`orientationAt`）。直接对倍角向量旋转 90° 得到的是 `2θ+90°`，只在梯度恰好水平/竖直时碰巧对——曾因此让精修一直在补偿错误方向（修掉后 demo 1500 图元 35.0→38.3 dB，现为 39.1）
- 工作分辨率上限 1024（WASM 是 2048）：引擎耗时 ∝ 像素数 × 层数
- 结果 `config.engine = "stroke-js"`、`config.algorithm = "stroke"`、`stats.psnr`。结果页「重新处理」对笔触式任务只显示提示不出按钮，`POST /retry` 返回 403——云端无法重跑，不能悄悄换成经典算法
- 同 400 图元、单实例（M2）：demo 310×244 经典 33.0 dB/357 s，笔触式 32.1 dB/0.36 s；img1 848×705 经典 25.0 dB/752 s，笔触式 22.5 dB/1.8 s；1500 图元笔触式 demo 39.1 dB/0.58 s、img1 26.5 dB/2.8 s（时间含 500 枚后的精修）。速度高约三个数量级，同预算保真度低 0–3 dB；低预算下线条类图像会有「铺底色」的雾（粗层均值色），预算充足时细层会抠干净。以上为浏览器实测值（结果页 `stats.psnr`），AA 光栅化会比引擎内部低约 1–1.5 dB
- **PNG 模式的三个专用处理**（都是踩过的坑，改动前先读）：
  1. 输入用**直通** RGBA（`prepareStrokeTarget` 只做拷贝），不要走 `prepareTarget`——后者为 Go primitive 把 RGB 预合成到白底、并按 floor+gamma 压缩 alpha，笔触引擎内部自己按 alpha 预乘，喂它等于合成两遍 + 先把半透明当更透明（demo 实测 29.8 → 25.7 dB）
  2. alpha 不能取目标均值：透明画布只能加不透明度，取均值会让密集处层层叠加越过目标（demo 字形 143 → 176）。要按 `a = (t_a − c_a)/(255 − c_a)` 的加权均值解「还差多少」，颜色再用预乘最小二乘解 `(t − c·(1−a))/a`
  3. 涂到完全透明区域的代价单独计费（`spillShare`，默认 0 = 不许外溢）：外溢的 alpha 永远擦不掉；允许 15% 外溢时环形图案的孔洞会被整个糊住（白底 PSNR 27.7 → 21.0 dB）
  - 透明任务的 `stats.psnr` 用 `psnrOnWhite`（合成到白底比 RGB），否则 4 通道预乘口径会显示 14 dB 这种吓人的数字

- 调参入口：`StrokeEngine.DEFAULTS`（`create({ params })` 可覆盖）；开发用基准脚本在 `/tmp/stroke_bench`（不入库），`NOWASM=1 node bench.mjs <name> <n> [seed] [paramsJSON]`
- **定位与局限（别对外说成别的算法）**：它是一个贪心算法——用图像梯度估局部纹理朝向、让长椭圆顺纹理落笔、由粗到细逐层试画、只保留最能降低局部颜色误差的笔。它**不是**《形衍九章》的实现，也不是高斯泼溅。它能保住不少油画纹理，但判据只有「这里颜色够不够像」，不会想到「一张有缺口的毛笔圈就能交代半个旋涡」这类一笔带出结构的画法；要往那个方向走需要新的笔触形状与判据，不是调参能解决的。与「从粗到细试画三遍」的常见描述的差别：这里是 7–8 层（`layerRatio` 1.7）而不是三遍

- 「输出尺寸」为二选一：按比例缩放（image\_scale）或指定分辨率（target\_width/height，此时缩放按 1.0）；指定分辨率模式上传图片后自动填充当前图片分辨率

## 开发注意事项

1. 前端 HTML 模板全部嵌入在 `server.py` 中，修改前端需同时改 server.py 和 `web/` 下的 JS/CSS
2. `gia/json_to_gia.py` 仅以 `.pyc` 形式发布，无源码；转换逻辑可通过 `convert_to_classic.py` / `convert_to_overlimit.py` 参考
3. 预设配置（图元 ID、尺寸等）定义在 `web/upload.js` 的 `PRESETS` 常量中
4. 服务默认端口 5555
5. Go primitive 可执行文件需放在 `tools/` 下，缺失时处理会失败
6. Lua 导出是纯 Python 实现，不依赖 `.pyc`：`lua_export.py` 从拟合结果生成 `PALETTE/ELEMENTS` 版式，`gia_lua.py` 从素材组 GIA 生成 `ROOT/ELEMENTS` 版式；两者共用同一份客户端运行时与脚本头部的使用说明，改动任一处需保持说明一致

