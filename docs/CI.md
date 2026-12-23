# CI 与发布流程

本文件说明本仓库的持续集成与 npm 发布机制。**改动 CI 配置、发布脚本或子包发布字段时，请同步本文件。**

> 相关文件：
> - [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) —— PR / 推送的质量门禁
> - [`.github/workflows/release.yml`](../.github/workflows/release.yml) —— 推 tag 发布到 npm
> - [`.github/workflows/pages.yml`](../.github/workflows/pages.yml) —— 官网 + 示例预览 + 虚拟几何文档站（`/docs-site/`）的 Pages 部署（见 §3.9）
> - [`scripts/release-packages.mjs`](../scripts/release-packages.mjs) —— 发布编排（可本地跑）
> - [`scripts/run-in-packages.mjs`](../scripts/run-in-packages.mjs) —— 逐包执行 npm 脚本
> - [`vitest.config.ts`](../vitest.config.ts) + [`vitest.setup.ts`](../scripts/vitest.setup.ts) —— 单元测试范围与全局补齐

---

## 1. 单元测试覆盖范围

CI 用根 `vitest run` 一次跑完全仓测试：

| 范围 | 说明 |
|---|---|
| `packages/feng3d/src/**/*.spec.ts` | 引擎主包测试与源码同目录（该包无独立 `test/`） |
| `packages/*/test/**/*.spec.ts` | 其余各子包的测试（有 `test/` 目录的包，数字不写死，由 `check-package-counts.mjs` 对照实测） |
| `scripts/test/**/*.spec.ts` | 仓库级脚本的测试（发布版本决策 `release-version.mjs`、Release 正文生成 `release-notes.mjs`、R2 判据层 `r2ModuleScope.spec.ts` 等） |

**当前基线：503 个测试文件（499 passed + 4 skipped）/ 5331 个测试用例通过 + 5 skip（合计 5336）**（vitest 5.0.3；2026-12-22 #1059 Phase F-B Phase 2 GPU 虚拟地址/多级页表集成新增 `virtualMemoryGpuPhaseF.spec.ts`（+1 文件/+10 单测）与 `virtualMemoryPoolPhaseF.spec.ts`（+1 文件/+9 单测，+2 文件/+19 条，含 fake GPUDevice/fake compute、共享页池 LRU/reconcile/ghost/feedback/generation/越界降级与控制器钩子接线）叠加此前 #1060 Phase F-A 内嵌 VTCM/AVIF 批量链路新增 `worldPhaseF1060.spec.ts`（+1 文件/+6 单测，含 N1 同偏移并发 in-flight 与 N3 重复贴图去重断言）、#1059 Phase F-A 跨资产引导前缀桥接新增 `bootstrapBridgePhaseF.spec.ts`（+1 文件/+2 单测）与 #1059 Phase F-B GPU 虚拟地址/多级页表 Phase 1 新增 `virtualMemoryPhaseF.spec.ts`（+1 文件/+12 单测，含 #1119 generation 24-bit 回绕与 src/index.ts 导出 smoke 各 1 条）与 #212 ORM Cb-null 固定金属度新增 `ormCbNullMetalness.spec.ts`（+1 文件/+8 单测）与 #1060 Phase F-B AVIF 直存新增 `worldAvifDirectPhaseF.spec.ts`（+1 文件/+8 单测，含 C-4 解码统计与 C-5 摘要/minor 负向拒绝）与 PR #1117 同场景同材质对比新增 `studioPbr.spec.ts`（+1 文件/+6 单测）叠加 #1059 Phase F 跨变换实例共享 `crossTransformSharing.spec.ts`（+1 文件/+4 单测）与基础 master #1106/#1107/#1108 增量后本机全量口径；本机 Windows 全量除已知无关 `scripts/test/gateExitCodesRoster.spec.ts` 临时目录 EBUSY 环境抖动外全过：排除该 spec 实测 502 文件（498 passed + 4 skipped）/ 5306 passed + 5 skipped，该 spec 单独运行 1 文件/25 条通过；CI Linux 全量以实际 run 为准；`virtual-mesh` 包 **60 文件（56 passed + 4 skipped 基准）/ 439 passed + 4 skipped（443）**；括号为 #1065 Phase C 历史批注：新增 9 文件 / 44 条；合并前历史读数 467/5086 为 #1063 Phase B 时口径）。

> **计数与口径勘误（#1063 Phase B，2026-12-17）**：本行与 §2.1 第 13 步统一以 **CI run 实测**为准（本机工作树若含临时/未跟踪目录会使文件/引用计数偏高）。本机 Windows 全量并行时，无关的 `scripts/test/gateExitCodesRoster.spec.ts` 临时目录清理偶发 `EBUSY` 环境抖动（单跑通过；Linux CI 全量不受影响；本机验证可 `--exclude` 该 spec，不据此改测试或门禁）。覆盖率表为一位小数显示口径，`coverage-summary` 为两位小数（如 67.9 vs 67.93），门禁以原始值与 `coverage-by-package --check` 为准，非门禁差异。覆盖率两位小数：master `e3a642bc1` CI 实测 68.34/59.02/62.51/69.36；历史 PR run 49992194765 实测 68.35/59.02/62.51/69.37（**历史 run，Branches 59.02%**）；审核前已审 head `adda5c001` run 49994610386 实测 **68.35/59.03/62.51/69.37（Branches 59.03%，15688/26573）**；合并 #1093 后最终代码线与审核修复后新 head run 以 PR #1092 正文/CI 为准（59.03%/59.02% 保留时均标注对应历史 run）。`check-doc-refs-in-code` 以 CI 读数为准（master `e3a642bc1` CI 实测 **2853 文件 / 236 引用**，PR run 49992194765 / 49994610386 均为 **2857 文件 / 238 引用**；合并 #1093 后新 head 读数见 PR 正文；本机含临时目录时更高，不再混写）。`virtual-mesh` 包当前实测（合并 #1091 + #1093 后）**34 个测试文件（31 通过 / 3 默认 skip 基准）/ 236 条通过 + 3 skip（共 34 文件 / 239 条含 skip；含 #1093 `qualityPhaseB.spec.ts` 等 +21 条与 #1059 `streamingPhaseB.spec.ts` 12 条 + 默认 skip `streamingPhaseBBench.spec.ts`）**。Phase A 参考基线 vs Phase B 权威基线、证据脱敏、链接可达性核对见 [virtual-mesh-ci-matrix.md](./virtual-mesh-ci-matrix.md) §5.1/§8。
基线 347 / 3817+1 skip 取自 master `c3deba318` 的 CI 实测；#652 第二批新增 1 个测试文件
（`gateCriteriaUnits.spec.ts` 27 条）+ `gateExitCodes.spec.ts` 14 条，按 1:1 计数得 348 / 3858+1 skip。
本批 rebase 到 master `17f70ae61` 时基线为 354 / 3904；issue #125 新增
`packages/addons/test/feng3dViewer.spec.ts` **16 条**，按 1:1 计数得 355 / 3920+1 skip。
本行按 2026-12-10 本机全量实测更新（issue #154 新增 2 个文件 9 条：
`computedExceptionSafety.spec.ts` 5 条 + `quitIfWebGPUNotAvailable.spec.ts` 4 条）。
本行原先记的是「234 / 2709」、§2.1 第 13 步记的是「252 / 2843」——**两处长期互不一致**（每次都只同步一处），
issue #652 落地时（新增 `scripts/test/r2ModuleScope.spec.ts` 的 46 条用例）按实测把两处一起对齐；
issue #679 补了 6 条全局槽位判据用例（46 → **52**），`check-verifier-wiring.mjs` 的条数断言同步。
issue #652 第四批（门禁自身的退出码回归）新增 3 个测试文件 **60 条**（`gateExitCodesCriteria.spec.ts` 24 +
`gateExitCodesRoster.spec.ts` 22 + `gateExitCodesStubs.spec.ts` 14），外加 `scanVolume.spec.ts` 的接线断言 +1，
合计 **+61 条**；本行按 2026-12-10 本机全量实测更新。

issue #652 第五批（活体验收类）新增 `scripts/test/gateExitCodesAcceptance.spec.ts` **19 条**（8 个脚本，见 §2.1.2「第五批」）。

这批测试同时产出覆盖率并校验阈值（issue #74），见 §1.3。

### 1.1 shortcut 与 terrain 曾经被排除

这两个子包原先写在 `vitest.config.ts` 的 `exclude` 里，理由是「依赖浏览器 / WebGPU 全局」。后果是**它们从未在 CI 里跑过**——测试文件在，但门禁看不到。

现在由 [`vitest.setup.ts`](../scripts/vitest.setup.ts) 补齐所需全局，两者纳入全量：

| 缺失全局 | 用途（issue #624 后的现状） |
|---|---|
| `self` + `addEventListener` / `removeEventListener` / `dispatchEvent` | `@feng3d/shortcut` 的 `windowEventProxy` 在**首次 `on()`** 时惰性解析出 `self` 并注册监听（#624 前是模块顶层 `new EventProxy(self)`、`on()` 随即注册，那时缺 `self` 会 `import` 即崩） |
| `MouseEvent` / `KeyboardEvent` / `WheelEvent` | shortcut 用 `instanceof` 区分输入类型（`KeyState.pressKey`、`EventProxy.onMouseKey`） |
| `GPUBufferUsage` 等 WebGPU 常量表 | `@feng3d/webgpu` 在**运行期**读（`WGPUBuffer.defaultGPUBufferUsage` getter、`WGPUTexture._getGPUTextureUsageFlags` 等；#624 前有 class static field 在 import 期读，已改 getter） |
| `GPUTexture` / `GPUBuffer` 类 | `@feng3d/webgpu` 的 `GPUTexture.prototype.createView` 原型补丁由**显式安装函数**装上（#624 前是模块顶层 IIFE），运行期路径仍要用到这两个类 |
| `ImageData` | `ImageUtil` 构造时 `new ImageData(...)`；#624 前 terrain 的默认高度图在模块加载期构造（已改惰性），运行期纹理构造仍要用 |

两点约定：

- **`self` 用真实事件派发而不是 no-op**。no-op 会让「监听器注册了却从不触发」这类缺陷表现为通过。
- **不要定义 `window`**。部分模块用 `typeof window === 'undefined'` 作为「非浏览器环境」守卫（见 `packages/addons/test/browser-stub.ts` 的注释），定义 `window` 会让守卫失效并走进浏览器专属分支。

`packages/feng3d/src/test/webgpu-stub.ts` 仍保留独立副本，因为它被 12 个 spec 直接 `import`，单包内单独跑测试时也要成立。两处都用 `typeof === 'undefined'` 守卫，先到先得，不会互相覆盖。

### 1.2 WebGPU 示例类型门禁

根 `package.json` 的 `workspaces` 是 `packages/*` + `packages/*/examples`。`types:packages` 先用 `scripts/run-in-packages.mjs types` 遍历各包，随后执行 `npm run types:webgpu-examples` 与 `npm run types --workspace feng3d-examples`；WebGPU 示例直接运行 TypeScript 6 的包内入口：

```bash
node ./node_modules/typescript/bin/tsc -p packages/webgpu/examples/tsconfig.json --noEmit
```

该命令已挂在 `types:packages` 上，因此 `.github/workflows/ci.yml` 现有的 `npm run types:packages` 步骤会同时检查包源码、WebGPU 示例与引擎示例；以后再增加任何类型错误都会直接失败。

#### 1.2.1 修前与修后读数（`typescript@6.0.3`）

issue #587 立案时记录 167 条。`@feng3d/tsl` 收编后，`webgpu/src/utils/*WGSL.ts` 把 `tsl/src` 带入同一类型图，2026-12-11 修复前实测为 **226 条**：

| 位置 | 修前 | 修后 |
|---|---:|---:|
| `packages/webgpu/examples/src` | 124 | 0 |
| `packages/tsl/src` | 59 | 0 |
| `packages/webgpu/src` | 41 | 0 |
| `packages/reactivity/src` | 2 | 0 |
| **合计** | **226** | **0** |

最终验收命令 exit 0、`error TS` 计数为 0，且 `packages/webgpu/examples/tsconfig.json` 仍保留 `noEmit: true`。

同一 `types:packages` 也覆盖 `packages/feng3d/examples`：修前 101 条（`TS2339` 46 / `TS2345` 30 / `TS2741` 15 / `TS2540` 6 / `TS2322` 2 / `TS2307` 1 / `TS2304` 1），修后 0 条。

#### 1.2.2 修复口径

1. **94 条 `TS2564`**：在 `webgpu/src/caches/*` 与 `tsl/src/*` 对由构造期 `computed(...)` 或初始化函数必定赋值的字段使用 definite assignment 断言；没有关闭 `strictPropertyInitialization`。
2. **8 条标准库能力错误**：示例 `lib` 从 ES2015/ES2020 对齐为各子包同口径的 `["ESNext", "DOM", "DOM.Iterable"]`；strict 系列选项未放宽。
3. **124 条示例错误**：补齐 `BindingResources`/`VertexAttributes`/uniform 值等精确类型；对 DOM、`OffscreenCanvas`、Response body 与可选绑定资源增加运行时守卫；按 `ComputePass.computeObjects` 的只读契约改为构造可变数组后整体引用，不再原地改写只读属性；GLB 加载器在解析入口校验必需数组和索引，并为 nullable GPU 生命周期字段显式建模。
4. 未使用 `any`、`@ts-ignore` 或 `@ts-expect-error`；确需依赖构造器建立的不变量时使用窄范围 definite assignment 断言。

#### 1.2.3 其余示例工作区

issue #587 的 `packages/webgpu/examples` 与本次修复的 `packages/feng3d/examples` 均已进入 `types:packages`。`packages/filesystem/examples` 仍有 1 条 `TS5107` 配置弃用，留作独立事项；不再用 `types:workspaces` 把它混入全仓类型链。

> 相关：issue #587；CI 步骤见 §2.1，已知缺口见 §6。

### 1.3 覆盖率门禁（issue #74）

`AGENTS.md` §13 早就写了「覆盖率建议 >80%」，但在此之前 `vitest.config.ts` 没有任何 coverage 配置——**建议没有执行者，等于没有**。现在由 `npm run test:coverage`（= `vitest run --coverage` **加** `node scripts/check-coverage-inflation.mjs`，后者见 §2.1）在跑完同一批测试后校验阈值，低一档就失败。

**阈值是「防止下降」的底线，不是「已达标」的宣告**：

> ⚠️ **阈值要随覆盖率的实质增长跟上**，不是只在换 vitest 时才重测。补齐某个包的测试之后，实测基线会抬升；此时若不调阈值，门禁的「防下降」作用就被削弱了（阈值会慢慢变成摆设）。
> 上一次上调见 issue #356：四项基线从 36.44/31.64/36.24/36.87 涨到 39.96/36.02/40.61/40.35，阈值同步从 35/30/35/35 提到 38/34/38/38。

> ✅ **本轮（issue #134）已按实测把那笔欠账还上**：旧阈值 `38/34/38/38` 曾落后实测 **12～18 个百分点**——覆盖率**掉 12 个点**门禁都不会红，「防下降」**当时等于失效**（正是上面那条警告说的「阈值变成摆设」）。
> 清理批（PR #576）留下了建议值 `54/44/51/54`，本批**没有照抄**：按「本项目估数不可靠」的教训**逐项复测了三遍**（同一份代码、同一台机器），实测与建议值吻合，才按「实测基线向下留余量」的口径定为 **`54/44/51/54`**。

| 指标 | 阈值 | 实测基线（2026-12-22 #1059 Phase F-B Phase 2 后本机全量实测；CI Linux 以实际 run 为准） | 余量 |
|---|---|---|---|
| 语句 | 52 | 70.7%（45812/64794） | 18.7 |
| 分支 | 42 | 62.2%（19569/31447） | 20.2 |
| 函数 | 45 | 64.4%（6760/10490） | 19.4 |
| 行 | 52 | 71.7%（40713/56811） | 19.7 |

> ✅ **issue #667 本批修掉了读数的「整份虚高」，阈值与新基线同步重定**（2026-10-05）。
> 根因是**内置 v8 provider 跨 worker 合并 V8 coverage 时丢函数条目**——`@bcoe/v8-coverage` 的
> `mergeScriptCovs` 用「函数根 range」当函数身份，而 V8 对未执行函数报的根 range 会与别的函数雷同，
> 于是 `count = 0` 的条目被丢弃，剩下的模块顶层 range（count = 模块加载次数）把整份文件算成已执行。
> 修法是 `vitest.config.ts` 改用本仓自定义 provider
> （`scripts/vitest-v8-coverage-provider.mjs`，只把合并 key 换成「函数名 + 根 range」）。机制、最小复现
> 与方案选型见 §2.1。
>
> **改动前后（本机、同一口径对照；改动前读数取自本批开发基点 `19d6065f0`）**：语句 **56.40 → 54.69**、
> 分支 **45.67 → 44.56**、函数 **54.15 → 51.56**、行 **56.45 → 54.65**——下降全部来自「虚高消失」，不是覆盖率退步。
> 13 个虚高基线文件里 **8 个**落回真实值（如 `PointGeometry.ts` 64/64 → 1/64、
> `WGPURenderPassColorAttachment.ts` 74/74 → 3/74）；`webgpu` 包从 40.1 落到 **25.9**。
> 阈值按新基线向下留约 2.5 个百分点重定为 **52 / 42 / 49 / 52**。
>
> ⚠️ **函数阈值已按闭包形态重定：49 → 45**（2026-10-05 第二批完成时）。#674 的「Logic 改工厂闭包对象形态」
> 让函数总数从 5696 一路涨到 6373（每个工厂的 getter / 显式委托 + 每个基座的组合函数都是新函数），
> 已覆盖 3143 → 3029，比例从 53.50 落到 47.52——**分母涨、分子几乎不动**，属形态变化带来的结构性下降，
> 不是用例退步。按「阈值取实测基线向下留余量」重定为 **45**（余量 2.52）；其余三项维持 52 / 42 / 52。
> 本表现已由 `coverage-by-package.mjs --check` 守住（见下），余量再漂就会被报出来。

> ⚠️ **本批（issue #645）复测发现这张表原先的读数已经漂了**（原记 55.96 / 46.05 / 53.23 / 56.17）：
> 语句与行几乎没动（55.96 → 55.96、56.17 → 55.98），但**分支 −0.66（46.05 → 45.39）、函数 +0.60（53.23 → 53.83）**
> ——这是后续批次改了被测代码 / 补了用例造成的，不是同一份代码的抖动（同一环境**连跑两次**的跑动 ≤0.01，
> 见下表；历史四次跑动也 ≤0.02）。
> 影响：**分支这一项的余量原先被高估了 0.66**（文档记 2.05、实际 1.39），其余三项变化不大。
> 已按本机实测更新；取证环境：`origin/master` 的 `69309811b`，整轮 `vitest run --coverage` **两次**
> （249 个测试文件 / 2825 个用例全过、678 个受统计文件，两次读数见上表），余量按**两次中较差的一次**算。
>
> ✅ **这一行现在有门禁校验了**（issue #667 收尾）：`scripts/coverage-by-package.mjs --check` 已把本表纳入比对
> ——实测基线用与分包行覆盖率相同的 `TOLERANCE`（0.5 个百分点），**阈值列与 `vitest.config.ts` 的
> `coverage.thresholds` 精确比对**（防「阈值改了、文档没改」）。
> 解析失败（表头缺失 / 行数不足 4 / 单元格写歪）同样报 problem，**不静默跳过**；
> 解析函数另带合成样例自检，启动时先跑、失败即退出（与 `scripts/r2-module-scope.mjs` 的自检同一做法）。
> 上面那句「漂了 0.65 也没有任何东西报出来」描述的是加门禁**之前**的状态，现已不成立。

> **2026-10-05 的读数为什么整体略高**：issue #134 收尾批（渐变族去 class）把 `gradient.spec.ts` /
> `minMaxGradient.spec.ts` 改写成 `gradientOps.spec.ts` / `minMaxGradientOps.spec.ts`（用例数净增 16），
> 并给 `fieldDiscovery.spec.ts` 补了 2 条纯数据控件类型用例（`objectview` 行覆盖率 66.2 → 75.2）。
> 阈值 `54/44/51/54` **未变**——本次是「实测抬升、余量变大」，按「阈值随实质增长才跟」的口径不动它。

> **余量为什么是约 2 个百分点**：同一环境、同一份代码连跑 4 次，跑动 **≤0.02 个百分点**（语句 55.87～55.89，分支 45.92～45.93，行 56.08～56.10，函数恒为 53.13）；但**跨环境更大**——CI 与本机之间、以及 CI 的 `push` run 与 `pull_request` run 之间，历史实测出现过 **±0.1～0.2** 的抖动（`path` 一行还有已登记的平台差异：本地 90.9 / CI 90.2，见本节表下的说明）。
> 阈值贴着实测线就会**随机红**；它的作用是「防下降」而不是「申报达标」，所以**宁可略低也不要卡在实测线上**。（`ci.yml` 里那句「向下 1 个百分点」是更早一版的注释，本轮口径是约 2 个百分点；`.github/workflows/` 本轮未改，以本节为准。）

> **CI 侧也复测了**（`push` run 只含本分支，`pull_request` run 是本分支 + 最新 master 的合并结果，**真正的合入门槛**）：push run 语句 55.89 / 分支 45.93 / 函数 53.13 / 行 56.09；两次 pull_request run 分别是 55.86 / 45.90 / 53.09 / 56.06 与 **55.85 / 45.89 / 53.09 / 56.06**。
> CI 侧的跨度是 **0.04 个百分点**，方向是 PR run 略低；本机与 CI 之间同样在 0.02～0.04 量级。**按已知最差实测**（55.85 / 45.89 / 53.09 / 56.06）算，新阈值的余量是 **1.85 / 1.89 / 2.09 / 2.06**——仍然留得住，三个 run 的阈值校验都通过。

> ⚠️ **升级测试基础设施（vitest / coverage provider）后必须按新口径重测阈值，不能沿用旧值。**
> 实证：vitest 3.2.6 → 5.0.2 时，同一份代码、同一套 include，
> 语句总数从 **56571 → 30142**、分支分母从 **4366 → 12996**、行总数从 56571 → 27049——
> v8 provider 换了插桩与 sourcemap 映射方式。沿用旧阈值的结果是门禁立刻全红（并非覆盖率真的掉了）。
> 这也是阈值写成「实测基线向下留余量」而不是「固定 60%」的原因：它本来就要随工具口径重测。
> **本轮只调阈值、没有升级基础设施**，这条警告继续有效。

两条配置上的取舍：

- **`include: packages/*/src/**/*.ts`**：没被任何测试触及的文件也进分母（否则「零测试的文件」根本不出现，覆盖率数字虚高）。vitest 5 已移除旧的 `all` 选项，这一职责由 `include` 承担——实测 643 个受统计文件里包含零测试的 `packages/error-logger`。
- **只排除 `*.spec.ts` 与 `*.d.ts`，不按包排除**：editor、particlesystem、error-logger 这些低分项留在分母里（当前值见下表，**不要在这里写死数字**——它们会变，写了就会过时），避免用「排除掉难测的包」把数字做上去。

> **2026-12-22（#1059 Phase F-B Phase 2 GPU 虚拟地址/多级页表 GPU 集成批，opt-in；本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测，CI Linux 全量以实际 run 为准）**：新增 `GPU/virtual-page-table.ts`、`GPU/virtual-page-table-lookup.ts`、`GPU/virtual-memory-pool.ts`、`shaders/tsl/virtualMemory.ts`、`test/virtualMemoryGpuPhaseF.spec.ts`（10 条）、`test/virtualMemoryPoolPhaseF.spec.ts`（9 条）、`test/helpers/fakeGpuComputeDevice.ts`、`scripts/verify-virtual-mesh-virtual-memory-phase2.mjs`、`scripts/test/virtualMemoryPhase2Verify.spec.ts`（3 条失败请求回归）与文档；`streaming-controller` 新增可选 `onFeedbackApplied/onGhostBypass` 回调（默认不调用）、`VirtualMeshStreamingSetup`/`data/VirtualMeshStreaming`/`VirtualMeshWorldDemo` 显式 opt-in 接线（`?vm=1`，默认路径不变）；**未改** Phase 1 `streaming/virtual-memory.ts`/其测试与 ORM/AVIF/VWP1/PR #1120 TSL 文件；`virtual-mesh` 文件 **83/88**、行 **85.3** / 语句 **83.6** / 分支 **76.5** / 函数 **89.1**；全局 **70.7 / 62.2 / 64.4 / 71.7**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；本包 **60 文件（56 passed + 4 skipped 基准）/ 439 passed + 4 skipped（443）**，全仓排除无关 gate spec **502 文件（498 passed + 4 skipped）/ 5,306 passed + 5 skipped（5,311）**（含该 spec 503 文件（499 passed + 4 skipped）/ 5,331 passed + 5 skipped（5,336））；`coverage-by-package-floors` 通过（地板未下调：`virtual-mesh` 80.34/74.64/87.38/82.96 保持）、`coverage-by-package --check` 通过（本表 virtual-mesh 行/全局基线表同步实测）；本地 `check-coverage-inflation` 出现既有 `packages/ui/src/text/TextMetrics.ts` 受 worker 分布影响的偶发候选（与本次虚拟几何改动无关，待 CI exact-head 复核）；浏览器 headless 验收 **43/43 PASS**（headless Chrome 真实 WebGPU，同世界包 A/B：截图 0 px 差异、设备显存 +262,144 B 页表容量、GPU 查表回读/查表/generation 0 mismatch、稳态帧 p50/p95 无回退；证据 pinned `pr-screenshots@1af4543/1059h/`）见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §9.8、[virtual-mesh-virtual-memory.md](./virtual-mesh-virtual-memory.md)、[virtual-mesh-tests.md](./virtual-mesh-tests.md) §22。
>
> **2026-12-22（#1059 Phase F 跨变换实例共享批：着色器侧实例变换 + 四流 GPU 共享；本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测，CI Linux 全量以实际 run 为准）**：新增 `test/crossTransformSharing.spec.ts`（4 条），更新 `streamingPhaseE2.spec.ts` 四流共享断言；修改 `GPU/shared-gpu-page-pool.ts`、`logic/VirtualMeshRuntime.ts`、`logic/VirtualMeshStreamingSetup.ts`、`shaders/tsl/{material,pbr,shadow,visibility,triCull}.ts`、`quality/{scale-constants,shadow,shared-shadow,tri-cull}.ts`、`data/VirtualMeshStreaming.ts`、`VirtualMeshWorldDemo.ts`、`scripts/verify-virtual-mesh-streaming-phasec.mjs`；`virtual-mesh` 文件 **76/81**、行 **84.6** / 语句 **82.9** / 分支 **76.4** / 函数 **88.6**；全局 **70.2 / 61.8 / 64.1 / 71.2**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；本包 **52 文件（48 passed + 4 skipped 基准）/ 378 passed + 4 skipped（382）**，全仓 **495 文件（491 passed + 4 skipped）/ 5,270 passed + 5 skipped（5,275）**（本机 Windows 排除 EBUSY 无关 spec 时 494 文件（490 passed + 4 skipped）/ 5,245 passed + 5 skipped，差异即该 1 文件 25 条）；`check-coverage-inflation` 通过（基线 5 个 function-count-only 不变）、`coverage-by-package-floors` 通过（地板未下调：`virtual-mesh` 80.34/74.64/87.38/82.96 保持）、`coverage-by-package --check` 通过（本表 `virtual-mesh` 行/全局基线表已同步实测）；浏览器 headless 验收 78/78（`--large-asset --eval-world`，含 10M+；`evalRealWorld` 未运行故较 Phase E2 81 少 3 项）见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §9.6。
>
> **2026-12-18（核心冲刺 E 世界/流式 Phase E2 批；合并 master #1105 后本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测，CI Linux 全量以实际 run 为准）**：新增 `streaming/world-page-scheduler.ts`、`GPU/shared-gpu-page-pool.ts` 解码流去重、`range-gap-planner` 跨资产分段、`streaming-loader` `prefetchedSlices`、`world-streaming` 跨资产 span/资产引导合并、`VirtualMeshWorldDemo`/`streaming-controller`/`VirtualMeshStreamingSetup`/`data/VirtualMeshStreaming.ts` 增量与 `test/streamingPhaseE2.spec.ts`（5 条）；`virtual-mesh` 文件 **76/81**、行 **84.5** / 语句 **82.8** / 分支 **76.3** / 函数 **88.6**；全局 **70.1 / 61.6 / 64.0 / 71.1**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；本包 **51 文件（47 passed + 4 skipped 基准）/ 374 passed + 4 skipped（378）**，全仓 **493 文件（489 passed + 4 skipped）/ 5,259 passed + 5 skipped（5,264）**（本机 Windows 排除 EBUSY 无关 spec 时 492 文件 / 5234 passed + 5 skipped，差异即该 1 文件 25 条）；`check-coverage-inflation` 通过（基线 5 个 function-count-only 不变）、`coverage-by-package-floors` 通过（地板未下调：`virtual-mesh` 80.34/74.64/87.38/82.96 保持）、`coverage-by-package --check` 通过（本表 `virtual-mesh` 行/全局基线表已同步实测）；浏览器 headless 验收 81/81 见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §9.5。
>
> **2026-12-18（核心冲刺 D 流式 Phase E 批；合并 #1104 核心冲刺 C 后本机与 CI 质量门禁实测）**：新增 `streaming/range-gap-policy.ts`、`streaming/range-gap-planner.ts`、`test/streamingPhaseE.spec.ts`（5 条）与 `world-streaming`/`slice-source`/`streaming-loader`/`VirtualMeshWorldDemo` 增量；`virtual-mesh` 文件 **71/74**、行 **84.5** / 语句 **82.9** / 分支 **77.0** / 函数 **88.9**；全局 **69.9 / 61.4 / 63.8 / 70.8**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；本包 **49 文件（45 passed + 4 skipped 基准）/ 364 passed + 4 skipped（368）**，全仓 **491 文件（487 passed + 4 skipped）/ 5,249 passed + 5 skipped（5,254）**（含 #1104 合并增量）；`check-coverage-inflation` / `coverage-by-package-floors`（地板未下调：`virtual-mesh` 80.34/74.64/87.38/82.96 保持）与 `coverage-by-package --check` 均通过（本表 virtual-mesh 行与全局基线表同步实测）；浏览器 headless 验收 75/75 见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §9.4。

> **2026-12-18（核心冲刺 E2 上传/压缩批：BC mip Worker / 离线 VTCM 缓存 / 贴图 Worker 解码 / 世界贴图全通道 BC 直传，本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测；CI 为 Linux 全量）**：新增 `GPU/texture-worker-{runtime,pool,types}.ts` + `texture-worker.ts`、`format/{vtc1-mip-cache,image-decode}.ts`、`test/textureWorkerPhaseE2.spec.ts`（5 条）与 `VirtualMeshTextureLoader`/`texture-upload`/`virtual-world-loader`/`world-streaming`/`VirtualMeshDemo`/`VirtualMeshWorldDemo` 增量；`virtual-mesh` 文件 **76/81**、行 **84.5** / 语句 **82.8** / 分支 **76.3** / 函数 **88.6**；全局 **70.1 / 61.6 / 64.0 / 71.1**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；本包 **51 文件（47 passed + 4 skipped 基准）/ 374 passed + 4 skipped（378）**；本机排除无关 `gateExitCodesRoster.spec.ts` 实测 492 文件（488 passed + 4 skipped）/ 5,234 passed + 5 skipped（5,239），CI Linux 全量含该 spec 约 493 文件 / 5,259 passed + 5 skipped（5,264，以实际 run 为准）；`check-coverage-inflation` / `coverage-by-package-floors`（地板未下调：`virtual-mesh` 80.34/74.64/87.38/82.96 保持）与 `coverage-by-package --check` 均通过（本表 virtual-mesh 行与全局基线表同步实测）；浏览器 headless 验收 16/16（Demo）+ 8/8（世界包）见 [virtual-mesh-parity-render.md](./virtual-mesh-parity-render.md) §9.4。

各包覆盖率现状（**本表由脚本生成，请勿手工编辑**）：

```bash
npm run test:coverage && node scripts/coverage-by-package.mjs   # 打印本表
node scripts/coverage-by-package.mjs --check                    # 与本节比对（分包行 + 文件数 + 全局阈值表），不一致则失败
#   ↑ 这条已在 CI 里跑（紧跟 `npm run test:coverage` 之后，复用它的 json 产出）
node scripts/coverage-by-package-floors.mjs                     # 按包地板：任一包任一指标跌破地板即失败（见 §1.3.1）
#   ↑ 已挂在 `npm run test:coverage` 的末尾（不是单列步骤），见 §1.3.1
```

| 包 | 行 | 文件 | 语句 | 分支 | 函数 |
|---|---|---|---|---|---|
| `navigation` | 97.8 | 3/3 | 94.3 | 84.0 | 100.0 |
| `watcher` | 97.6 | 2/2 | 96.7 | 83.3 | 100.0 |
| `editor-plugin-rotate` | 95.7 | 4/5 | 95.8 | 100.0 | 90.9 |
| `reactivity` | 95.5 | 17/18 | 95.4 | 89.9 | 93.6 |
| `eslint-plugin-feng3d` | 95.2 | 6/6 | 92.8 | 74.5 | 100.0 |
| `path` | 90.2 | 2/2 | 90.2 | 86.3 | 78.8 |
| `addons` | 90.2 | 32/34 | 87.7 | 77.6 | 79.2 |
| `math` | 87.1 | 58/64 | 87.1 | 80.2 | 92.8 |
| `event` | 86.6 | 5/8 | 87.0 | 80.3 | 86.0 |
| `serialization` | 85.9 | 2/2 | 84.7 | 77.2 | 90.8 |
| `vscode-3dviewer` | 85.7 | 2/2 | 81.6 | 58.0 | 75.0 |
| `virtual-mesh` | 85.3 | 83/88 | 83.6 | 76.5 | 89.1 |
| `ui` | 84.1 | 15/16 | 82.8 | 69.2 | 79.9 |
| `cannon-plugin` | 81.9 | 22/22 | 79.6 | 70.8 | 54.1 |
| `error-logger` | 81.5 | 1/1 | 80.6 | 63.4 | 53.8 |
| `particlesystem` | 80.8 | 46/46 | 80.3 | 64.7 | 83.7 |
| `tsl` | 77.4 | 98/115 | 75.1 | 66.3 | 70.9 |
| `shortcut` | 77.1 | 8/8 | 77.2 | 62.6 | 80.0 |
| `objectview` | 75.2 | 2/3 | 75.2 | 70.2 | 66.7 |
| `feng3d` | 74.6 | 140/155 | 73.5 | 64.5 | 69.5 |
| `filesystem` | 68.4 | 9/13 | 71.2 | 78.9 | 66.2 |
| `assets` | 63.7 | 19/20 | 63.9 | 44.5 | 48.4 |
| `polyfill` | 62.4 | 7/9 | 63.5 | 67.5 | 58.3 |
| `terrain` | 54.6 | 3/7 | 52.8 | 26.8 | 43.9 |
| `webgpu` | 48.0 | 70/140 | 48.2 | 41.4 | 51.7 |
| `editor` | 31.4 | 110/208 | 31.4 | 29.3 | 26.0 |
| `webgl` | 15.3 | 27/68 | 15.2 | 12.9 | 9.3 |

> **2026-12-17（issue #1059 Phase C 流式统一 GPU 4 KB 页池/自适应 ring/准入/共享解码池/贴图并行批，本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测；CI 为 Linux 全量）**：新增 `packages/virtual-mesh/src/GPU/shared-gpu-page-pool.ts`、`test/{streamingPhaseC,streamingPhaseCEdge}.spec.ts`（9+12 条）与默认 skip `streamingPhaseCBench.spec.ts`；`virtual-mesh` 文件 **60/63**、行 **83.9** / 语句 **81.6** / 分支 **75.0** / 函数 **88.1**（新增 GPU 装配/共享池经 `streamingPhaseC`/`streamingPhaseCEdge` 边界测试与浏览器 42/42 e2e 覆盖；地板未下调：80.34/74.64/87.38/82.96 以上）；本包 **35 passed files + 4 skipped 基准（39 文件）/ 272 passed + 4 skipped**；全量（本机排除 Windows EBUSY 无关 spec）**469 passed files + 4 skipped（473）/ 5,107 passed + 5 skipped**；全局 **69.1 / 60.0 / 63.2 / 70.1**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；本表 virtual-mesh/particlesystem 行与全局基线表同步实测（`coverage-by-package --check` 通过）；`check-coverage-inflation` 通过（基线 5 个 function-count-only 不变）、`coverage-by-package-floors` 通过（26 包×4 指标）；Phase C 浏览器验收 42/42、Phase B 回归 35/35、Phase A 回归 28/28 见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §9.2。
>
> **2026-12-17（issue #1060 Phase C 贴图/GPU 直传/mip/AVIF·WTX1/VWP1 去重/VMR3 优化批，本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测（该无关 spec 在 Windows 全量并行时临时目录清理可能 EBUSY；CI 为 Linux 全量））**：新增 `packages/virtual-mesh/src/format/vtc1-mip.ts`（mip 链/BC 重编码/下采样）、`tools/vgm-offline/{wtx1.mjs,avif-interop.mjs}`、`scripts/{bench-virtual-mesh-textures-phasec.mjs,verify-virtual-mesh-textures-phasec.mjs}` 与 `packages/virtual-mesh/test/texturesPhaseC.spec.ts`（10 条）；计数口径（**CI 为权威**）：合并 master `24e80c6ba`（#1096/#1062C）**前**本批独立读数为本机（Windows，排除无关 `scripts/test/gateExitCodesRoster.spec.ts` 25 条）461 files / 5,061 tests、CI（Linux 全量含该 25 条）462 files / 5,086 tests；**合并后**（本 head）本机 **467 passed files + 3 skipped (470) / 5,086 passed + 4 skipped (5,090)**，CI（Linux 全量含该 25 条）**468 files / 5,111 tests**（以 CI 实跑账本为权威，本机计数仅本地参考）；本机全局覆盖率 **68.78 / 59.56 / 62.84 / 69.80**（阈值 52/42/45/52 未变；CI 质量门禁实测通过）；`virtual-mesh` 文件 **59/62**、行 **83.4**、语句 **81.1**、分支 **75.0**、函数 **87.6**（`coverage-floors` 通过、`check-coverage-inflation` 通过、`coverage-by-package --check` 已同步本表）；新增 Phase C 基准 `docs/benchmarks/1060c-assets-bench.{json,csv}`；GPU 无头验收 `verify-virtual-mesh-textures-phasec.mjs` **27/27 PASS**（本机 canonical GPU report：Chrome `159.0.8154.60` headless、UA `HeadlessChrome/159.0.0.0`、viewport 1440×840 DPR=1、adapter vendor `nvidia` / architecture `ampere`（`device` 未暴露，不写具体 GPU 型号）、0 validation error；CI 无 GPU 不跑）；`vm-asset-pipeline.mjs` 新增 64² VTC1→WTX1 3 项离线检查。

> **2026-12-17（issue #1061 Phase B 画质进阶批：PBR 材质/贴图完整整合 + 阴影/后处理/天空盒最小统一 + 逐三角形剔除+间接绘制 + 移动端档位 + 10M+ 验收，本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测（该无关 spec 在 Windows 全量并行时临时目录清理出现 EBUSY 环境抖动，独立单跑通过；CI 为 Linux 全量））**：新增 `packages/virtual-mesh/src/quality/{shadow,tri-cull}.ts`、`src/shaders/tsl/{postprocess,shadow,tonemap,triCull}.ts`、`src/logic/VirtualMeshPbr.ts` 纯函数扩展（`resolveVirtualMeshLighting`/`buildPbrUniformValues`/`buildPostUniformValues`/`summarizePbrTextureBytes`/`createPbrMaterialFromTextures`）、`src/quality/mobile-compat.ts` 15 项 + `recommendQualityProfile`/`selectTextureUploadPath`、`test/qualityPhaseB.spec.ts`（21 条，含阴影相机/偏置、逐三角形剔除 CPU 参考、移动端 15 项与 low/medium/high 档位、PBR 材质/uniform、`transformLoadedVirtualMeshAsset` 每实例变换与世界包默认 fetch 分支、Phase B 着色器断言）与 `shaders.spec.ts` 反射扩至 27 模块；合并 master #1091（#1059 Phase B 流式）后：`virtual-mesh` 文件 **51/54 → 57/60**（新增 12 个 Phase B 源文件全部有覆盖；未覆盖仍为纯类型 `data/VirtualMeshStreaming.ts`、GPU 装配 `logic/VirtualMeshStreamingSetup.ts`、Worker 入口 `streaming/decode-worker.ts`）、行 **83.0** / 语句 **80.6** / 分支 **74.7** / 函数 **87.6**，本包 **34 个测试文件 / 239 条（236 passed + 3 skipped 基准 spec）**；全量（排除 Windows EBUSY 无关 spec）**462 files（459 passed + 3 skipped）/ 5,047 tests（5,043 passed + 4 skipped）**；全局 **68.57 / 59.37 / 62.75 / 69.58**（语句/分支/函数/行），阈值 `52/42/45/52` 未变；按包地板通过（`virtual-mesh` 实测 80.57 / 74.65 / 87.58 / 82.99 ≥ 门槛 80.14 / 74.44 / 87.18 / 82.76；**未下调地板基线**，通过补 `transformLoadedVirtualMeshAsset`/默认 fetch 单测恢复行与分支余量）；`check-coverage-inflation` 通过（基线不变）；`coverage-by-package.mjs --check` 通过（本表 virtual-mesh/particlesystem/tsl/webgpu/math 行与全局基线表已同步实测）；证据见 [virtual-mesh-quality.md](./virtual-mesh-quality.md) §16–§21 与 PR 正文。
>
> **2026-12-17（#1062 Phase B 编辑器集成批，本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测）**：新增 7 个测试文件 / 27 条用例——`packages/virtual-mesh/test/phaseBComponent.spec.ts`（3）、`packages/editor/test/{virtualMeshViewport,virtualMeshProject,oavVirtualMeshAsset,virtualMeshInspector,virtualMeshViewPhaseB}.spec.ts`（6/7/2/3/3）、`scripts/test/editorHostRange.spec.ts`（3）；覆盖主视口控制器（pass/等价相机/多组件/回退/生命周期）、项目导入/引用解析/缩略图/面板 Phase B、检查器配置与专属控件、宿主 Range 206/项目 `/virtual-mesh/*` 路由；`virtual-mesh` 行 **81.9 → 82.0** / 语句 **79.3 → 79.4** / 函数 **87.4 → 87.6** / 分支 74.5（46/49 文件）；`editor` 行 **25.0 → 29.4**（文件 **100/201 → 104/204**，语句 29.3 / 分支 25.8 / 函数 24.8）。合并 master（含 #1089 Phase B 资产世界包）后全量（排除 Windows 临时目录 EBUSY 的无关 `gateExitCodesRoster.spec.ts`）**459 files（457 passed + 2 skipped）/ 5,010 passed + 3 skipped**（该 spec 25 条本机单独跑通过；CI Linux 全量约 460 files（458 passed + 2 skipped）/ 5,035 passed + 3 skipped）；全局 **67.94 / 58.64 / 62.16 / 68.93**（语句/分支/函数/行），阈值 `52/42/45/52` 未变；按包地板通过（地板未下调：`virtual-mesh` 81.08 行 / 78.70 语句 / 74.28 分支 / 86.62 函数；`editor` 25.02 / 24.96 / 21.47 / 22.01）；`check-coverage-inflation` 通过（基线不变）；`coverage-by-package --check` 通过（仅本表 editor/virtual-mesh 行同步）。另：`scripts/gen-objectview-schema.mjs` 纳入 `packages/virtual-mesh/src` 后 schema 为 **128 类型 / 785 字段**（`docs/ARCHITECTURE_V2.md` §3.1 marker 已同步）。
>
> **2026-12-17（#1062 Phase C 编辑器主视口深度/阴影统一 + 共享资产缓存 + 资源浏览器缩略图网格/assetId + 异步 GPU 统计 + 预览设备统一，本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测）**：新增 6 个测试文件 / 25 条用例——`packages/virtual-mesh/test/phaseCSharedCache.spec.ts`（4）、`packages/editor/test/{virtualMeshSceneLighting,editorWebGPU,virtualMeshViewportPhaseC,virtualMeshProjectPhaseC,virtualMeshBrowser}.spec.ts`（4/4/5/5/3）；覆盖共享资产实例缓存（并发去重/引用计数/统计/失败与在途重置）、场景光照/阴影提取与局部光方向、默认共享 PBR 材质、`initEditorWebGPU` 与预览 `waitForWebGPU` 设备统一/生命周期、主视口 `overlayDepth`/`setLighting`/共享缓存键/异步 GPU 统计与回退、assetId 解析/重命名/缺失回退/批量导入、资源浏览器缩略图映射；全量 **466 passed + 3 skipped（469 files）/ 5,075 passed + 4 skipped（5,079）**；覆盖率：`virtual-mesh` 行 **82.9** / 语句 **80.5** / 分支 **74.5** / 函数 **87.3**（文件 58/61）、`editor` 行 **31.0** / 语句 **30.8** / 分支 **27.9** / 函数 **25.8**（文件 108/208）；全局 **68.60 / 59.43 / 62.78 / 69.62**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；按包地板通过（地板未下调：`virtual-mesh` 分支余量 0.08；`editor` 25.02/24.96/21.47/22.01）；`check-coverage-inflation` 通过（基线 5 个 `function-count-only` 不变）；本表 `virtual-mesh`/`editor` 行已同步；当前 schema 为 **128 类型 / 795 字段**（Phase B 行 785 为当时读数，`docs/ARCHITECTURE_V2.md` §3.1 marker 随代码为 795）。**CI 数值口径**：以上 466/5,075 为本机（Windows）排除已知临时目录 EBUSY 的无关 `scripts/test/gateExitCodesRoster.spec.ts`（25 条）后的读数；**CI run `50012786229`（Linux，head `a0fa7b303`）实测 467 passed + 3 skipped（470 files）/ 5,100 passed + 4 skipped（5,104）**（差异即该 1 文件 25 条），CI 覆盖率全局 **68.60 / 59.41 / 62.77 / 69.62**（语句/分支/函数/行，与本地 68.60/59.43/62.78/69.62 的微小差异为平台/额外 spec，均高于阈值且门槛通过）；vite/覆盖率门禁以 CI run 为准。
>
> **2026-12-17（issue #1065 Phase B 虚拟几何单测与边缘覆盖批，本机全量 `vitest run --coverage` 实测）**：新增 9 个测试文件 / 64 条用例——`packages/virtual-mesh/test/{vgcEdge,streamingEdge,qualityEdge,assetEdge,importCli}.spec.ts`（47 条：VGC1 头/容器/VMT3/RAW/解码 API/VGS1 合成记录边界与 `pack-vgc1`/`verify-vgc` CLI；流式控制器 CPU 兜底/反馈失败/间隔节流/取消/缓存直装/init；页缓存/页池/切片源/Range/引导/Worker 可控端口/loader mock；Hi-Z 两阶段 4 桶边界与补洞掩码；Visibility 对比/软光栅边界；移动端评估汇总；资产校验/路径解析/组件基座；`virtual-mesh-import.mjs` 导入/导出/校验 CLI）、`packages/editor/test/{virtualMeshPreviewIntegration,virtualMeshView}.spec.ts`（11 条：mock WebGPU/runtime 的预览控制器共享/自建设备、回退、流式收敛、统计回读、并发代数取消；面板组合式逻辑 onMounted/调试 API/本地文件/挂载/选中联动/拖拽/卸载）、`scripts/test/virtualMeshBenchThresholdsEdge.spec.ts`（5 条：阈值公式/基线校验/硬门禁/软件与跨环境 SKIP/`--enforce-perf`/CLI 退出码与 `--json` 输出）、`packages/polyfill/test/lazy.spec.ts`（1 条：执行 `lazy.getvalue` 工厂/普通值分支，消除 CI Linux worker 分布下 `packages/polyfill/src/Types.ts` 被覆盖率虚高判据误报为新增候选的问题）；并修复测试发现的三处生产边界缺陷：`worker-decode-pool.ts` 降级切换主线程时初始化等待计数未清零（多 Worker 异步初始化失败会挂起 `initAsset`）、`VirtualMeshAsset.ts` 无斜杠基准路径解析误取首字符、`virtualMeshPreview.ts` 初始化失败原因被回退提示覆盖。`virtual-mesh` 行 **79.4 → 81.1**、文件 **39/42**、语句 **76.5 → 78.7** / 分支 **69.4 → 74.3** / 函数 **83.3 → 86.6**（本包 **24 个常规测试文件 / 181 条通过 + 1 个默认 skip 基准 spec**）；`editor` 行 **21.3 → 25.0**（文件 **100/201**，语句 25.0 / 分支 21.5 / 22.0；`virtualMeshPreview.ts` 行 99.1、`VirtualMeshView.ts` 100）；全量测试 **448 files（447 passed + 1 skipped）/ 4,989 passed + 2 skipped（4,991）**；全局读数 **67.35 / 58.05 / 61.67 / 68.29**（语句/分支/函数/行），阈值 `52/42/45/52` 未变；`scripts/coverage-floors-baseline.json` 按本机实测仅上调本批影响的两个包地板（`virtual-mesh` 语句 78.70 / 分支 74.28 / 函数 86.62 / 行 81.08，`editor` 24.96 / 21.47 / 22.01 / 25.02；其余包保持原基线，history 记录）；`check-coverage-inflation` 通过（基线不变，5 个 function-count-only 冻结）；`coverage-by-package --check` 通过；测试资产全部复用仓库小型夹具 + 临时目录生成，无新增二进制资产入库；GPU 回读仍由 `virtualMeshQualityVerify.mjs` / `virtualMeshVerify.mjs` / `virtual-mesh-streaming-demo.mjs`（headless Chrome）承担，CI 仅跑 CPU/纯函数最小集合（缺口清单见 [docs/virtual-mesh-tests.md](virtual-mesh-tests.md) §7/§10）。
>
> **2026-12-17（issue #1061 Phase C 画质进阶批：共享主场景阴影/cubemap IBL/FXAA·MSAA 4×/深度 SSAO/严格 DispatchIndirect/画布条件 usage/10M+ 自动门禁，本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测（该无关 spec 在 Windows 全量并行时临时目录清理出现 EBUSY 环境抖动，独立 25 条通过；CI 为 Linux 全量））**：新增 `packages/virtual-mesh/src/quality/{shared-shadow,environment,antialiasing,ssao,thresholds}.ts`、`packages/webgpu/src/utils/canvasUsage.ts`、`test/qualityPhaseC.spec.ts`（29 条）、`test/qualityThresholds.spec.ts`（6 条）、`packages/webgpu/test/canvasUsage.spec.ts`（5 条）、`scripts/check-virtual-mesh-quality-thresholds.mjs`、`docs/benchmarks/1061c-quality-{thresholds,summary}.json`、`virtualMeshQualityPhaseCVerify.mjs`（128 19 项 + 10M+ 3 项 = 22/22 PASS，0 error）；`virtual-mesh` 文件 **65/68**、行 **83.8** / 语句 **81.7** / 分支 **75.2** / 函数 **88.2**（本包 41 文件：37 passed + 4 skipped，307 passed + 4 skipped；分支地板未下调，通过补边界测试恢复分支余量）；`webgpu` 文件 **70/140**、行 **47.5** / 语句 **47.7** / 分支 **40.8** / 函数 **51.6**；`tsl` 文件 96/113、行 **75.5** / 语句 **72.2** / 分支 **63.0** / 函数 **66.2**；全量（排除无关 EBUSY spec）**472 passed files + 4 skipped (476) / 5,147 passed + 5 skipped (5,152)**；全局 **69.25 / 60.32 / 63.35 / 70.24**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；`check-coverage-inflation` 通过（基线 5 个 function-count-only 不变）、`coverage-by-package-floors` 通过、`coverage-by-package.mjs --check` 通过（本表 virtual-mesh/tsl/webgpu 行已同步）；证据/剩余见 [virtual-mesh-quality.md](./virtual-mesh-quality.md) §22–§26 与 PR 正文。**合并 master #1099（#1065 Phase C 测试）后本机全量（排除 Windows EBUSY 无关 spec）**：**481 passed files + 4 skipped (485) / 5,191 passed + 5 skipped (5,196)**；`virtual-mesh` **84.6** 行 / **82.9** 语句 / **77.6** 分支 / **88.8** 函数（**65/68** 文件；45 文件 = 41 passed + 4 skipped / 335 passed + 4 skipped）；`webgpu` **47.5 / 47.7 / 40.8 / 51.6**（70/140）、`tsl` **75.5 / 72.2 / 63.0 / 66.2**（96/113）、`editor` **31.4 / 31.4 / 29.3 / 26.0**（108/208）；全局 **69.60 / 61.15 / 63.44 / 70.48**（语句/分支/函数/行，阈值 `52/42/45/52` 未变）；`check-coverage-inflation` / `coverage-by-package-floors`（地板未下调）/ `coverage-by-package --check` 全通过。
> **2026-12-17（issue #1065 Phase C 测试/覆盖补齐批，本机全量 `vitest run --coverage --maxWorkers=4` 实测）**：新增 9 个测试文件 / 44 条用例——`packages/virtual-mesh/test/{sharedGpuPagePoolDevice,streamingPhaseCWorkerErrors,streamingPhaseCErrorPaths,formatPhaseCErrorPaths}.spec.ts`（4/6/6/12 条：虚拟 GPUDevice 统一 GPU 4 KB 页池装配/写入/回读/销毁与超限报错、indices/payload 份额为 0、SharedPagePool 边界；共享 Worker 池 init error/onerror/运行期 onerror/重建失败/dispatch 抛错/排队与在途取消/迟到响应/追加资产部分失败与全部失败降级/严格抛错/dispose/主线程解码后取消；世界流式缺 total/前缀 200 回退/整包长度不一致/取页失败隔离与非隔离/在途取消/未知资产与 abort 打开/贴图并行失败与取消；VMR3 确定性损坏分支、VWP1 头/段/清单/四表/稀疏前缀错误分支、VTC1 mip 均匀块与非法尺寸、PNG/AVIF 指标、世界静态加载器默认 fetch/资产与贴图失败包装/单资产回退）、`packages/editor/test/{virtualMeshViewportPhaseCEdge,virtualMeshProjectLightingEdge,oavVirtualMeshAssetEdge,editorWebGPUEdge}.spec.ts`（3/4/2/3 条）、`scripts/test/docsSiteScripts.spec.ts`（4 条：rewriteMarkdownLinks 边界、buildDocsSite 两次构建确定性、checkStatic 正常通过/缺产物/坏配置/坏链与未外链/图片缺失/本机 D 盘路径/manifest 不一致失败、checkOnlineLinks 200/404/网络异常）；并最小修复测试发现的 3 处真实缺陷（`GPU/shared-gpu-page-pool.ts`：`streamShares.indices=0` 时索引 arena 0 预算构造抛错、`recommendSharedGpuStreamShares` 非有限 extent 使份额变 NaN；`editor/src/feng3d/virtualMeshPreview.ts`：并发 `loadAsset` 过期代次 `settleReady(false)` 误决议新代次 `waitForReady` 返回 false）。读数：`virtual-mesh` 行 **83.9 → 84.7** / 语句 **81.6 → 82.8** / 分支 **75.0 → 77.7** / 函数 **88.1 → 88.7**（文件 60/63 不变；本包 43 个 spec 文件 = 39 passed + 4 skipped 基准 / 300 passed + 4 skipped；新增 4 文件 28 条），`editor` 行 **31.0 → 31.4** / 语句 **30.8 → 31.4** / 分支 **27.9 → 29.3** / 函数 **25.8 → 26.0**（文件 108/208 不变）；全量 **483 files（479 passed + 4 skipped）/ 5,176 passed + 5 skipped（5,181）**（较本批前 +9 文件 +44 条）；全局 **69.5 / 60.8 / 63.3 / 70.4**（语句/分支/函数/行，精确 69.45/60.79/63.28/70.35），阈值 `52/42/45/52` 未变；`scripts/coverage-floors-baseline.json` 未下调（`coverage-by-package-floors` 通过，`virtual-mesh` 地板 80.34/74.64/87.38/82.96、`editor` 24.96/21.47/22.01/25.02 均保持），`check-coverage-inflation` 通过（5 个 `function-count-only` 基线不变），`coverage-by-package --check` 通过（本表 `virtual-mesh`/`editor` 行与全局基线表已同步实测）；文档站 `node scripts/build-docs-site.mjs --quiet && node scripts/check-docs-site.mjs` 静态校验 PASS（页面 59、复制资产 107、链接重写 637、内链 871 / 外链 449 / 图片 1，0 坏链；未部署未发布）；详见 [virtual-mesh-tests.md](./virtual-mesh-tests.md) §14。
>
> **2026-12-17（issue #1061 Phase A 画质进阶批，本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测（该无关 spec 在 Windows 全量并行时临时目录清理出现 EBUSY 环境抖动，独立 23 条通过；CI 为 Linux 全量））**：新增 `packages/virtual-mesh/src/quality/{hiz,occlusion-culling,visibility,visibility-codec,scale-constants,mobile-compat}.ts`、`src/shaders/tsl/{hiz,visibility}.ts`、`test/quality.spec.ts`（19 条：Hi-Z 金字塔/边界分支、两阶段遮挡+二次补洞/随机 30 组性质/校验器、Visibility r32uint 编解码/8×8 tile/软光栅+解析/退化与边界分支、尺度常量/移动端评估）、`shaders.spec.ts`（扩至 7 条/17 模块反射与 storage ≤8）、`packages/tsl/test/qualityShaderSupport.spec.ts`（5 条：u32 片元输出/块栈/纯纹理 usampler），并新增 `packages/tsl/src/core/blockStack.ts` 与 TSL 块栈迁移、`packages/webgpu/src/utils/readPixels.ts` 多字节格式修复；`virtual-mesh` 文件 **28/32 → 36/40**（新增 8 个源文件全部有覆盖；未覆盖仍为 `index.ts` barrel、纯类型 `data/VirtualMeshStreaming.ts`、GPU 装配 `logic/VirtualMeshStreamingSetup.ts`、Worker 入口 `streaming/decode-worker.ts`，后两者由 50/50 headless GPU 验收覆盖真实路径）、行 78.9 → **78.7** / 语句 75.1 → **75.8** / 分支 67.1 → **67.1** / 函数 82.1 → **84.1**；`tsl` 行 74.9 → **75.0**、文件 95/112 → **96/113**、语句 71.6 → **71.7** / 分支 62.1 → **62.5** / 函数 65.4 → **65.7**；本包 **18 个常规测试文件 / 125 条通过 + 1 个默认 skip 基准 spec**（新增 quality.spec 19 + shaders.spec 扩 1）；全量测试（排除该 spec 的 432 files / 4,860 passed + 2 skipped；该 spec 23 条单跑通过，合计 434 files（433 passed + 1 skipped）/ 4,883 passed + 2 skipped）；全局读数 **66.45 / 56.57 / 61.03 / 67.48**（语句/分支/函数/行；不含被排除 spec 的 scripts 覆盖），阈值 `52/42/45/52` 未变；按包地板通过（`virtual-mesh` 实测 75.78 / 67.14 / 84.06 / 78.73 均 ≥ 门槛 74.93 / 66.85 / 81.91 / 78.68；通过补充边界分支单测恢复，不改地板基线）；`check-coverage-inflation` 通过（基线不变，5 个 function-count-only 冻结；`mobile-compat.ts` 因 4 次调用恰等于模块加载 4 次被旧判据误报，已补默认输入/超单缓冲上限评估用例使调用数 5 且分支覆盖真实）；`node scripts/coverage-by-package.mjs --check` 通过（表已同步实测）；证据见 [virtual-mesh-quality.md](./virtual-mesh-quality.md) §9/§11。
>
> **2026-12-17（#1061 Phase A 审核复审补充：`readPixels` 多字节格式针对性单测）**：新增 `packages/webgpu/test/readPixels.spec.ts` **6 条**（真实 `readPixels()` + 最小 GPUDevice 替身；覆盖 r32uint 5×3 / r32float 7×2 / rgba32float 3×2 / rg16uint 5×2 / rgba8unorm 5×2 / r8unorm 65×2 的 256B 行对齐去 padding、TypedArray 类型/元素逐项、buffer size/usage、`copyTextureToBuffer` 参数、提交 1 次/destroy、不支持格式报错），补齐 P2 readPixels 覆盖缺口；本机（排除 Windows 临时目录 EBUSY 的无关 `gateExitCodesRoster.spec.ts`，该 spec 23 条独立通过）`vitest run --coverage` 实测：`webgpu` 文件 **69/139**、语句 **47.4** / 分支 **40.1** / 函数 **51.3** / 行 **47.2**（原 68/139、46.5 / 39.6 / 51.2 / 46.3）；`virtual-mesh` 36/40、75.8 / 67.1 / 84.1 / 78.7 与 `tsl` 96/113、71.7 / 62.5 / 65.7 / 75.0 不变；全量（排除该无关 spec）**433 files（433 passed + 1 skipped）/ 4,866 passed + 2 skipped**（合计 434 files（434 passed + 1 skipped）/ 4,889 passed + 2 skipped；CI Linux 全量以新 head 的 PR #1084 checks 为准）；全局 66.5 / 56.6 / 61.0 / 67.5，阈值 `52/42/45/52` 未变；按包地板通过；`check-coverage-inflation` 通过；`coverage-by-package --check` 表已同步（仅 `webgpu` 行更新）；#1061 其余读数与说明见上一条。
>
> **2026-12-17（issue #1059 Phase A 流式加载与页缓存批，本机 `vitest run --coverage` 实测）**：新增 `packages/virtual-mesh/src/streaming/*`（含 Range 源/slice 源/Worker 协议与解码池/DAG 驻留/feedback ring/loader/controller）、`src/GPU/{page-unpack,streaming-page-pool}.ts`、`src/shaders/tsl/feedback.ts`、`src/logic/VirtualMeshStreamingSetup.ts`、`src/data/VirtualMeshStreaming.ts` 与 `test/streaming*.spec.ts`（8 文件 / 36 条，含真实本地 Range 206 server + 假 Worker 池 + 页池 + mock feedback ring 端到端集成）、`tools/vgm-offline/range-server.mjs`、`scripts/virtual-mesh-streaming-demo.mjs`（headless Chrome 28/28 PASS）、示例页 `VirtualMeshStreamingDemo.*` 与 Vite dev/preview Range 中间件；`virtual-mesh` 文件 **28/32**（新增未覆盖：`index.ts` barrel、纯类型 `data/VirtualMeshStreaming.ts`、GPU 装配 `logic/VirtualMeshStreamingSetup.ts`、Worker 入口 `streaming/decode-worker.ts`——后两者由浏览器验收 28/28 覆盖真实路径；行覆盖 79.6 → **78.9**，因新增 GPU 装配文件未计入 Node 覆盖，**属结构性变化非功能回退**；语句 74.6 → **75.1** / 分支 65.6 → **67.1** / 函数 80.4 → **82.1**）；本包 **17 个常规测试文件 / 105 条通过 + 1 个默认 skip 基准 spec**；全量测试 **431 files（430 passed + 1 skipped）/ 4,858 passed + 2 skipped（4,860）**（含 1 个默认 skip 的 `vgc-codec-bench.spec.ts`）；全局读数 **66.11 / 56.38 / 60.58 / 67.16**（语句/分支/函数/行），阈值 `52/42/45/52` 未变；`scripts/coverage-floors-baseline.json` 仅按本机实测上调 `virtual-mesh` 四项地板（语句 75.13 / 分支 67.05 / 函数 82.11 / 行 78.88；其它包地板未动，history 记录）；`scripts/coverage-inflation-baseline.json` 不变（5 个 function-count-only 冻结，`check-coverage-inflation` 通过）；`node scripts/coverage-by-package.mjs --check` 通过；本机 Windows 上 `vitest run --coverage` 进程退出码为 1（431 files 全部通过、全局四项高于阈值、inflation/floor 手工复核均通过），CI（Linux）以实际 run 为准，证据见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §8。
>
> **2026-12-17（issue #1060 Phase B 贴图/世界包/元数据熵压缩批，合并 master #1065 Phase B 后本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测（该无关 spec 在 Windows 全量并行时临时目录清理出现 EBUSY 环境抖动；CI 为 Linux 全量））**：新增 `packages/virtual-mesh/src/format/{vtc1,vmr3-decoder}.ts`、`src/GPU/texture-upload.ts`、`src/world/{vwp1-format,virtual-world-loader}.ts`、`src/logic/VirtualMeshPbr.ts`、`src/shaders/tsl/pbr.ts` 与 `test/{vtc1,vwp1,vmr3-edge,pbr,assets-bench}.spec.ts`（`assets-bench.spec.ts` 默认 skip，仅基准时运行并动态加载世界加载器避免 coverage 采集期失真；`pbr.spec.ts` 增补 `uploadVtc1ToGpuTexture` 直传/CPU 回退/256B 行对齐/dispose 分支测试覆盖 `texture-upload.ts`）；合并 master 的 #1065 Phase B 5 个测试文件 47 条后：`virtual-mesh` 文件 **46/49**（未覆盖为 GPU 装配 `logic/VirtualMeshStreamingSetup.ts`、Worker 入口 `streaming/decode-worker.ts` 等）、行 **81.9** / 语句 **79.3** / 分支 **74.5** / 函数 **87.4**；本包 **28 个常规测试文件 / 199 条通过 + 2 个默认 skip 基准 spec**（共 30 文件 / 199 passed + 2 skipped）；全量（排除该无关 spec）**450 passed files + 2 skipped（452）/ 4,982 passed + 3 skipped（4,985）**（该 spec 23 条独立通过，CI Linux 全量含它）；全局读数 **67.65 / 58.38 / 61.87 / 68.62**（语句/分支/函数/行），阈值 `52/42/45/52` 未变；`check-coverage-inflation` 通过（基线 5 个 function-count-only 冻结不变）、按包地板通过（#1065 Phase B 更新的 `virtual-mesh` 地板 78.70/74.28/86.62/81.08 保留，合并后实测 79.32 / 74.50 / 87.42 / 81.90 ≥ 门槛；分支 74.50 ≥ 门槛 74.08，通过补 `uploadVtc1ToGpuTexture` 测试达标，不改地板基线）、`coverage-by-package.mjs --check` 通过（本表已同步实测）；VTC1/VWP1/VMR3 格式与量化见 [virtual-mesh-world.md](./virtual-mesh-world.md) 与 [virtual-mesh-codec.md](./virtual-mesh-codec.md) §12。
>
> **2026-12-17（issue #1059 Phase B 流式：多资产/共享 4 KB 池/ghost bypass/feedback 降频/10M+ 实测批，合并 master #1090（#1062 Phase B）后本机 `npx vitest run --coverage --exclude scripts/test/gateExitCodesRoster.spec.ts` 实测（该无关 spec Windows EBUSY 抖动；CI 为 Linux 全量））**：新增 `packages/virtual-mesh/src/GPU/{shared-page-arena,shared-page-pool}.ts`、`src/streaming/{world-streaming,multi-asset-residency,feedback-throttle}.ts` 与 `test/streamingPhaseB.spec.ts`（12 条）+ 默认 skip `test/streamingPhaseBBench.spec.ts`；合并 #1090 的 `test/phaseBComponent.spec.ts`（3 条）后：`virtual-mesh` 文件 **51/54**（未覆盖仍为纯类型 `data/VirtualMeshStreaming.ts`、GPU 装配 `logic/VirtualMeshStreamingSetup.ts`、Worker 入口 `streaming/decode-worker.ts`；后两者由 Phase B 浏览器验收 40/40 + 线上预览 17/17 覆盖真实路径）、行 **83.0**（83.03）/ 语句 **80.4**（80.40）/ 分支 **74.6**（74.62）/ 函数 **87.6**（87.57）；本包 **30 个常规测试文件通过 / 215 条通过 + 3 个默认 skip 基准 spec**（共 33 文件 / 215 passed + 3 skipped）；全量（排除 Windows EBUSY 无关 spec）**458 passed files + 3 skipped（461）/ 5,022 passed + 4 skipped（5,026）**（CI Linux 含该 spec 约 462 files / 5,047 passed + 4 skipped）；全局读数 **68.35 / 59.02 / 62.51 / 69.37**（语句/分支/函数/行），阈值 `52/42/45/52` 未变；`scripts/coverage-floors-baseline.json` 保留 Phase B 上调的 `virtual-mesh` 地板（语句 80.34 / 分支 74.64 / 函数 87.38 / 行 82.96；合并后实测 80.40/74.62/87.57/83.03 均不低于门槛，分支高门槛余量 0.18 > 0.20 容差内；其它包地板未动，history 记录）；`check-coverage-inflation` 通过（基线 5 个 function-count-only 冻结不变）、`coverage-by-package --check` 通过（本表/全局基线已同步实测）；editor 行 29.4 / 104/204 / 29.3 / 25.8 / 24.8 沿用 #1090 实测；Phase B 浏览器验收 40/40、线上预览 17/17 与 Node 基准见 [virtual-mesh-streaming.md](./virtual-mesh-streaming.md) §8。
>
> **2026-12-17（issue #1060 Phase A 编解码批，合并 master `8683eb5c4`（含 #1065 Phase A）后本机合并树实测）**：新增 `packages/virtual-mesh/src/format/{vgc-format,vgs1-decoder,vgc-decode}.ts`、`test/vgc-codec.spec.ts`（13 条）、`test/vgc-codec-bench.spec.ts`（默认 skip 的基准采集）、`tools/vgm-offline/{vgc-codec,pack-vgc1,verify-vgc}.mjs`、`scripts/bench-virtual-mesh-codec.mjs` 与文档/基准数据；`virtual-mesh` 行覆盖 **66.2 → 79.6**（合并 #1065 Phase A 的 73.2 后再并入 #1060 Phase A：文件 15/16；语句 74.6 / 分支 65.6 / 函数 80.4）；全量测试 **424 files（423 passed + 1 skipped）/ 4,822 passed + 2 skipped（4,824）**（Windows 本机并行跑 `scripts/test/gateExitCodesRoster.spec.ts` 遇已知临时目录 EBUSY 抖动；覆盖率采集排除该无关 spec 后为 423 files / 4,799 passed + 2 skipped，该 spec 23 条单跑通过，CI 为 Linux）；全局读数 **65.69 / 55.79 / 60.03 / 66.72**（语句/分支/函数/行），阈值 `52/42/45/52` 未变；`scripts/coverage-inflation-baseline.json` 不变（5 个 function-count-only；`vgc-codec-bench.spec.ts` 改为仅在基准实际运行时动态加载 `VirtualMeshRuntime`，避免默认 skip 时 collection 期加载使 `shaders/tsl/index.ts` 单函数真实调用数 6 与模块加载数 6 偶然相等触发 V4 判据边缘命中）；按包地板仍通过（#1065 Phase A 更新的 `virtual-mesh` 地板 70.05 / 62.28 / 75.81 / 73.16 保留，合并后实测高于门槛）；本机 `node scripts/coverage-by-package.mjs --check` 通过（CI 以最终 run 为准）。
>
> **2026-12-16（issue #1055 虚拟几何运行时最小闭环批，CI 实测）**：新增 `@feng3d/virtual-mesh` 原型包（13 个 src 文件，10/13 有覆盖；语句 60.82 / 分支 38.32 / 函数 61.34 / 行 64.59）与 12 条最小单测（`.vgm` 解析 / VMZ8 解码 / 页池 / 基线 / CPU 参考 / 父子冲突 / TSL 生成与反射），并同步 #1054 之后 master 的实测读数（`tsl` 行 73.7 → 74.9、`feng3d` 131/146 → 132/147 等）；全局 **64.65 / 54.42 / 59.69 / 65.69**（语句/分支/函数/行），阈值 `52/42/45/52` 未变；按 CI 实测将 `virtual-mesh` 纳入 `scripts/coverage-floors-baseline.json`。取证：CI 质量门禁的 coverage artifact（最新全量基线见 §1：417 个测试文件 / 4768 用例通过 +1 skip）。
>
> **2026-12-16（issue #1056 示例页与量化指标批，CI run 49831762249 / 新 head run 49839032698 实测）**：新增 `packages/virtual-mesh/test/runtimeLoad.spec.ts`（3 条：默认 fetch 加载统计、`fetchAsset` 注入、HTTP 404 分支），`virtual-mesh` 行覆盖 **64.59 → 66.2**（文件 10/13 → 12/13；语句 62.1 / 分支 38.9 / 函数 63.0；测试 15 条 = 12 + 3）；全量测试 **417 files / 4768 passed / 1 skipped（合计 4769）**（两 run 一致）；全局读数：**分支 54.41% 引用 run 49831762249 的 coverage-summary**（语句 64.72% / 分支 54.41% / 函数 59.71% / 行 65.76%）；新 head run 49839032698 复测为语句 64.72% / 分支 54.43% / 函数 59.71% / 行 65.77%（±0.1pp 摆动；汇总取一位小数两轮均为 64.7 / **54.4** / 59.7 / 65.8，均在阈值表容差内），阈值 `52/42/45/52` 未变；文档链接 94 文件 / 652 相对链接 / 坏链 0；代码内文档路径 run 49831762249 为 2711 文件 / 210 引用、run 49839032698 为 2711 文件 / 212 引用（本地工作树含临时目录计数 2733/216，非权威、不混写）。
>
> **2026-12-17（issue #1065 Phase A 虚拟几何单测与边缘覆盖批，本机 `test:coverage` 实测）**：新增 5 个单测文件 / 41 条用例（`vgmFormat.spec.ts`、`decodeRobustness.spec.ts`、`builderFixtures.spec.ts`、`offlineInvariants.spec.ts`、`selection.spec.ts`）+ 2 个测试辅助 + 10 个确定性 `.vgm` 夹具（`manifest.json` 记字节数/sha256，源 OBJ、重新生成脚本与覆盖缺口见 [docs/virtual-mesh-tests.md](virtual-mesh-tests.md)）；`virtual-mesh` 行覆盖 **66.2 → 73.2**（文件 12/13 不变；语句 62.1 → **70.0** / 分支 38.9 → **62.3** / 函数 63.0 → **75.8**），`virtual-mesh` 测试 15 → **56** 条，全量测试 **422 files / 4809 passed / 1 skipped（合计 4810）**；全局读数 **65.23 / 55.45 / 59.90 / 66.14**（语句/分支/函数/行），阈值 `52/42/45/52` 未变；`scripts/coverage-floors-baseline.json` 按实测仅上调 `virtual-mesh` 地板（语句 70.05 / 分支 62.28 / 函数 75.81 / 行 73.16），`check-coverage-inflation` 基线不变（5 个 `function-count-only` 冻结）；离线不变量校验脚本 `tools/vgm-offline/verify-vgm-invariants.mjs` 与夹具清单校验 `verify-test-fixtures.mjs` 已由 `offlineInvariants.spec.ts` / `builderFixtures.spec.ts` 覆盖并纳入全量测试（CI 质量门禁自动运行，无需新增 workflow）。

> **2026-12-16（issue #1054 @feng3d/webgpu 能力适配 spike 批，本机实测）**：新增 13 条 spike 单测
> （TSL 反射/布局、VM 原文 WGSL 反射、`workgroupsIndirect` 间接分发、`getGPUDevice` 透传、timestamp 回写 mutation 回归），
> `webgpu` 行 **41.1 → 45.9**（文件 **66/138 → 68/139**，语句 41.4 → 46.1、分支 35.6 → 39.0、函数 47.7 → 51.2）；
> 全局 **64.74 / 54.97 / 59.47 / 65.61**（语句/分支/函数/行），阈值 `52/42/45/52` 未变。

> **2026-12-11（issue #128 渲染批处理阶段 2）**：新增 `ForwardBatch.ts` 的实例数据 /
> shader 派生辅助与 `ForwardRenderer` 接入测试后，`feng3d` 行 **75.0 → 75.7**（文件
> **130/145 → 131/146**，语句 74.7、分支 64.6、函数 69.3）。全局读数
> **64.25 / 54.40 / 59.08 / 65.06**（语句 / 分支 / 函数 / 行），阈值 `52/42/45/52` 未变。
> 取证：本机 `npm run test:coverage`（409 个测试文件 / 4638 用例通过 +1 skip）后生成上表读数。

> **2026-12-11（issue #59 阶段 1 GPU 顶点拾取批，rebase 到最新 master 后本机实测）**：新增
> `packages/feng3d/src/pick/GpuVertexPick.ts` + `gpuVertexPicking.ts`（含 32 条单测）与
> `packages/particlesystem/src/GpuVertexPick.ts`（含 10 条单测）后，`feng3d` 行
> **74.4 → 75.0**（文件 **128/143 → 130/145**，语句 74.3、分支 64.2、函数 68.8）、
> `particlesystem` 行 **80.1 → 80.8**（文件 **45/45 → 46/46**，语句 80.3、分支 64.9、函数 83.7）。
> 全局 **63.89 / 53.88 / 58.81 / 64.63**（语句/分支/函数/行），阈值 `52/42/45/52` 未变。

> **2026-12-11（issue #57 分帧多任务调度器阶段 1，rebase 到 `554f1ea77` 后本机实测）**：新增
> `packages/feng3d/src/utils/TaskScheduler.ts` 与 20 条纯逻辑用例
> `packages/feng3d/src/utils/TaskScheduler.spec.ts`（新文件行覆盖 100%），`feng3d` 行 **71.1 → 73.2**
> （文件 **122/137 → 123/138**，语句 72.5 / 分支 60.9 / 函数 67.0）。本批只改 `packages/feng3d`
> 的源码 / 测试 / 示例与文档，其它包读数由同一轮 `npm run test:coverage` 复测、在容差内一致；
> 全局 **63.00 / 52.81 / 57.98 / 63.74**（语句/分支/函数/行），阈值 `52/42/45/52` 未变。
> 按 §1.3.1 的维护流程用本轮实测 `--update` 同步按包地板（feng3d 四项随实测抬升）。
> 取证：本机 `npm run test:coverage`（392 个测试文件 / 4400 用例通过 +1 skip）后跑
> `node scripts/coverage-by-package.mjs` 生成本表读数。

> **2026-12-11（issue #98 GPU 资源池阶段 2 批，本机实测）**：新增基准纯函数
> `packages/webgpu/src/utils/benchmarkStats.ts` 与 13 条用例，`webgpu` 行 **39.6 → 40.5**
> （文件 **65/137 → 66/138**，语句 39.9 → 40.8 / 分支 33.1 → 34.2 / 函数 46.4 → 47.1）；
> 全局 **63.72 / 53.61 / 58.72 / 64.46**（语句/分支/函数/行），阈值 `52/42/45/52` 未变。
> 取证：本机 `npm run test:coverage`（402 个测试文件 / 4544 用例通过 +1 skip）后跑
> `node scripts/coverage-by-package.mjs` 生成本表读数。

> **2026-12-11（issue #98 GPU 资源池阶段 3 批，本机实测）**：`ResourcePool` 扩字节预算 +
> 5 个字节统计字段，新增 5 条纹理估算用例与 2 条 Buffer / Texture 接入用例，`webgpu` 行
> **40.5 → 41.1**（文件 66/138 不变，语句 40.8 → 41.4 / 分支 34.2 → 35.6 / 函数 47.1 → 47.7）；
> 全局 **64.12 / 54.32 / 58.97 / 64.88**（语句/分支/函数/行），阈值 `52/42/45/52` 未变。
> 取证：本机 `npm run test:coverage`（408 个测试文件 / 4639 用例通过 +1 skip）后跑
> `node scripts/coverage-by-package.mjs` 生成本表读数。

> **2026-12-11（issue #47 水面材质阶段 1，rebase 到最新 master 后本机实测）**：新增
> `WaterMaterial` / TSL 水面着色器 / `waterWaves.ts` 纯函数与 23 条单测，`feng3d` 行 **74.0 → 74.4**
> （文件 **125/140 → 128/143**，语句 73.3 → 73.7 / 分支 62.6 → 63.1 / 函数 68.1 → 68.5）；
> 全局 **63.42 / 53.36 / 58.49 / 64.15**（语句/分支/函数/行），阈值 `52/42/45/52` 未变。

> **2026-12-11（issue #42 示例浏览阶段 1 批，rebase 到 `ed3103c24` 后本机实测）**：`editor` 行 **19.4 → 20.1**
> （文件 **94/194 → 96/197**，新增 `src/examples/examplesManifest.ts`、`src/vue-app/views/ExamplesView.ts`
> 与 `test/examplesBrowser.spec.ts`）。本批只改 `packages/editor` 与 `packages/feng3d/examples` 的
> 构建配置；全局 **61.73 / 51.67 / 56.57 / 62.49**（语句/分支/函数/行），阈值 `52/42/45/52` 未变。

> **2026-12-11（issue #99 Floating Origin 阶段 1 验收批，PR #1009，rebase 到最新 master 后本机实测）**：
> 本批新增 `packages/feng3d/src/core/eyeRelative.spec.ts` 的 2 个 f32 上传统计量化用例与
> `packages/feng3d/src/render/eyeRelativeRender.spec.ts` 的 6 个接入层映射契约用例，
> `feng3d` 行 **70.3 → 70.4**（文件 **118/133** 不变；语句 69.7 → 69.8、分支 58.4 → 58.6、
> 函数 63.7 → 64.2）。基线取 master 上 #128 渲染批处理批的读数（70.3 / 118/133）；
> 本批只改 `packages/feng3d` 的测试与文档，其它包读数由同一轮 `npm run test:coverage` 复测、
> 在容差内一致；阈值 `52/42/45/52` 未变。取证：本机 `npm run test:coverage`
> （378 个测试文件 / 4168 用例通过）后跑 `node scripts/coverage-by-package.mjs` 生成本表读数。

> **2026-12-11（issue #128 渲染批处理阶段 1，rebase 到 `5cc95a916` 后本机实测）**：新增
> `packages/feng3d/src/render/batch/RenderBatch.ts` 与 9 条纯逻辑用例；
> `feng3d` 行 **69.9 → 70.3**（文件 **117/132 → 118/133**，语句 69.7 / 分支 58.4 / 函数 63.7）。
> 全局 **61.33 / 51.07 / 55.98 / 62.05**（语句/分支/函数/行），阈值 `52/42/45/52` 未变。

> **2026-12-10（issue #120 ObjectView 设置模式批，PR #988）CI 实测**：`editor` 行
> **18.8 → 19.4**（文件 **90/192 → 94/194**，新增 `src/configs/objectViewSettings.ts` 与
> `test/objectViewSettings.spec.ts`）。本批只改 `packages/editor` 与文档，全局读数由同一 CI run 复测。

> **2026-12-10（issue #43 事件接线批）CI 实测**：`event` 行 **85.5 → 86.6**（新增目标钩子注册表用例）、
> `feng3d` 行 **68.8 → 68.9**（文件 **114/129 → 115/130**，新增 `packages/feng3d/src/core/EventHooks.ts`）。
> 本批只改 `packages/event` 与 `packages/feng3d`，全局读数由同一 CI run 复测，与上方全局阈值表在容差内一致
> （阈值 `52/42/45/52` 未变）。

> **2026-12-10（issue #6 骨骼挂点阶段 1 批）本机实测**：新增
> `packages/feng3d/src/animators/skeleton/BoneAttachment.ts` 及其 17 条单测后，`feng3d` 行
> **69.1 → 69.9**（文件 **116/131 → 117/132**，语句 68.6 → 69.4、分支 56.4 → 57.8、
> 函数 62.6 → 63.2）；新文件行覆盖 **100%（88/88）**、语句 95.5、分支 86.9、函数 100。
> 全局 **61.32 / 50.95 / 55.97 / 62.04**（语句/分支/函数/行），阈值 `52/42/45/52` 未变。

> **2026-12-10（issue #1 导航网格阶段 1 批，评审后拆包并 rebase 到最新 master）本机实测**：导航模块从
> `feng3d` 拆到 `@feng3d/navigation` 后，`feng3d` 行保持 **69.1**（文件 **116/131**，沿用 #999 的实测），
> 新包 `navigation` 行 **97.8**（文件 3/3，语句 94.3 / 分支 84.0 / 函数 100.0）；
> 全局 **61.03 / 50.52 / 55.76 / 61.74**（语句/分支/函数/行）。阈值 `52/42/45/52` 未变。

> **2026-12-10（issue #154 设备重建批，PR #979）CI 实测**：`webgpu` 行 **36.6 → 37.4**
> （文件 64/137 不变），新增 `packages/webgpu/test/WebGPUDeviceLost.spec.ts`
> （7 条：两次丢失都重建 / 监听不重复 / destroyed 不重建 / destroy 后不复活 /
> 重建期间被打断 / 重建失败 / 超限停止），首次执行 `WebGPU` 的自动重建与防风暴分支。
> 本批只改 `webgpu` 包，全局读数由同一 CI run 复测，与上方全局阈值表在容差内一致。

> **2026-12-10（issue #154 栈溢出 + 错误风暴批，PR #1002）本机实测**：`webgpu` 行
> **37.4 → 38.8**（文件 **64/137 → 65/137**，语句 37.7 → 39.1、分支 30.6 → 32.0、
> 函数 43.4 → 45.4）。新增 `packages/webgpu/test/quitIfWebGPUNotAvailable.spec.ts`
> 并给 `WebGPUDeviceLost.spec.ts` 补 2 条（重建期不提交 / 提交失败只报一次），
> 覆盖了设备不可用闸门与监听移除分支；`reactivity` 的同批新增用例使该包读数
> 95.1 → 95.1（分支 89.6 → 89.8、函数 93.6 → 93.7，在容差内）。
> 全局读数由同一轮 `npm run test:coverage` 复测：语句 60.58 / 分支 50.11 /
> 函数 55.55 / 行 61.27，阈值 `52/42/45/52` 未变。

> **2026-12-11（issue #98 GPU 资源池阶段 1 批）本机实测**：`webgpu` 行
> **38.8 → 39.6**（文件 65/137 不变，语句 39.1 → 39.9、分支 32.0 → 33.1、
> 函数 45.4 → 46.4）。新增通用池的 factory、acquire/release、N 帧回收与
> Buffer/Texture key 用例，并补接入层的延迟销毁断言。全局
> **61.28 / 51.01 / 55.91 / 62.01**（语句/分支/函数/行），阈值
> `52/42/45/52` 未变；本批只改 `webgpu`、文档与对应测试。

> **2026-10-05（#709 收编 `@feng3d/tsl` 批）本机实测**：`packages/tsl` 作为第 **22** 个包进入分母
> ——82 个 `src/.ts`、320 个用例（`packages/tsl/test`，随根 `vitest run` 一起跑），
> 首次读数 **行 52.8（39/82 文件有覆盖）**，落在 30%~60% 档。
> 本批 rebase 到含 #674 的最新 master 后重测：全局 **54.07 / 44.88 / 52.21 / 54.42**，
> 阈值 `54/44/51/54` **未变**（余量 2.07 / 2.88 / 3.21 / 2.42；函数总数 5874 → **6875**，其中 tsl 贡献 823 个）。
> tsl 的加入让全局读数小幅下降：分母 +82 个文件，其中 **43 个当前零覆盖**（`glsl/` 的各内置函数与
> `types/` 的类型包装层没有被单测直接触及；收编批只做「原样迁移 + 门禁对齐」，不新增用例，见 issue #709）。
> 受统计文件 **683 → 765**。

> **2026-10-17（GPU 资源引用计数批 #89）本机实测**：`webgpu` 行 **35.0 → 35.9**（文件 62/136 → 63/137），
> 新增 `packages/webgpu/test/GpuResourceRef.spec.ts`（5 条：共享释放 / deferred release / 归零后重建 /
> 换装 churn 计数收敛 / `created == freed + 存活`），首次执行 `utils/GpuResourceRef.ts` 与
> `WGPUBuffer`、`WGPUBufferBinding`、`WGPUBindGroupEntry` 的 `hold` / `release` 路径。
> 全局 **60.0 / 49.5 / 54.6 / 60.6**，阈值 `52/42/45/52` 未变（余量 8.0 / 7.5 / 9.6 / 8.6）。

> **2026-10-05（蒙皮第二批 #337）本机实测**：已 rebase 到最新 master（含 #674 批 1 的 Geometry 工厂化、
> #652 的门禁脚本退出码回归用例），新增测试文件
> `packages/feng3d/src/animators/skeleton/skinningVertexLayout.spec.ts`（顶点缓冲布局离线验收），
> 全量 **303 个测试文件 / 3392 个用例**。`webgpu` 行 **40.1 → 42.5**：新用例首次打通
> `WGPUVertexBufferLayout` 的顶点布局路径（此前该路径只在真 GPU 渲染时走到，单测覆盖不到）；
> `feng3d` 行 **67.2 → 68.0**（#674 批 1 工厂化后由本批新用例托回）。全局四项
> **56.47 / 45.73 / 53.97 / 56.55**，阈值 `54/44/51/54` **未变**（余量 2.47 / 1.73 / 2.97 / 2.55）。

> **2026-10-05（`@feng3d/ui` 四批新架构迁移批）本机实测**：全局 **57.51 / 47.15 / 54.98 / 57.69**（语句/分支/函数/行），
> 其中 `ui` 自己的行覆盖率 **77.3（12/14 文件）**——四批迁移把 `packages/ui/src` 全部迁到「纯数据接口 + Logic」的同时
> 补齐了用例（本轮 +62 例）。阈值 `54/44/51/54` **未变**：本次是「实测抬升」，余量 3.51 / 3.15 / 3.98 / 3.69，
> 按上面「阈值随实质增长才跟」的口径留到下次统一上调。

> **2026-10-05（UI 接线收尾批）本机实测**：全局 **56.1 / 45.6 / 54.0 / 56.1**（语句/分支/函数/行），
> 阈值 `54/44/51/54` **仍未变**（余量 2.1 / 1.6 / 3.0 / 2.1）。本批新增 14 例（`feng3d` 的
> `ComponentType.spec.ts` 7 例 + `ui` 的 `uiWireup.spec.ts` 7 例），`ui` 行覆盖升到 **77.6**、
> `feng3d` 升到 **67.5**（`serialization` / `polyfill` / `editor` 的读数随本轮全量重跑同步）。
> 读数已 **rebase 到最新 master**（含 `caches/*` 30 处 `ChainMap` lazy-init 那批——它揭穿了 webgpu
> 的覆盖率虚高，见上一条），故全局语句比本批单独跑时低约 1.5 个点：那是那批的已知影响，不是本批的回退。
> 余量已压到 1.6～3.0，**下次有实质增长时应一并上调阈值**。

> **2026-10-05（UI 独立渲染 Pass 批）本机实测**：全局 **54.06 / 45.2 / 47.89 / 54.3**（语句/分支/函数/行），
> 阈值 `52/42/45/52` **未变**。本批把 UI 改成**独立渲染 Pass**
> （`packages/ui/src/core/UIPass.ts`：布局驱动 + 树序收集），`UIMaterial` 换成真正的 UI 材质与
> WGSL 着色器，组件类型登记表加了 `renderPass` 维度（主场景渲染列表跳过非 `forward` 的组件）。
> `ui` 行覆盖 **76.4 → 77.7**（文件 12/14 → **13/15**，新增 `UIPass.ts` 与 `test/uiPass.spec.ts`）；
> 受统计文件 **771**。读数已 rebase 到含 #674 闭包形态与 #711 TSL 材质批的最新 master。

> **2026-10-05（UI 世界空间批）本机实测**：全局 **54.44 / 45.42 / 48.08 / 54.7**（语句/分支/函数/行），
> 阈值 `52/42/45/52` **未变**。本批补上 `UIRenderMode.WorldSpace`（此前只有字段声明、没有消费点）：
> `UIUniforms.u_projection` + `uiMaterialWGSL` 的 `cameraUniforms` 分支、`CanvasLogic.layout` 在世界空间
> 不复位宿主变换、`ForwardRenderer.prepareExtraRenderObjects` 同时注入相机 uniform。
> `ui` 行覆盖 **77.7 → 78.3**（文件 13/15 → **14/15**，新增 `test/worldSpace.spec.ts`）；
> 受统计文件 **779**（含新收编的 `cannon-plugin`）。

> **2026-10-05（世界空间拾取批）本机实测**：全局 **55.52 / 46.12 / 49.41 / 55.83**（语句/分支/函数/行），
> 阈值 `52/42/45/52` **未变**。本批让 `CanvasRenderer.worldRayIntersection` 支持**世界空间 UI 的拾取**：
> 按父级 Canvas 的 `renderMode` 选射线（屏幕空间用画布鼠标射线、世界空间用传入的世界射线）、
> 世界空间下把射线按**世界 y 镜像**（与顶点着色器 `-worldPosition.y` 一致）、
> 归一化用的尺寸在 `Transform2D.size` 缺失时**回退到 `TransformLayout.size`**（issue #729 的镜像时机）。
> 新增 4 条世界空间拾取用例（原 2 条 → 6 条），`ui` 行覆盖 **78.3**（14/15 文件，分支 / 函数 61.3 / 78.9）；
> 受统计文件 **797**。

> **`webgpu` 行为什么从 60.6 变成 59.9**（2026-10-05，R2 空参缓存 lazy-init）：该包 4 个缓存容器从
> 「类 `static` 字段初始化」改成「`static get` + 首次访问创建」——改前那 4 行在模块加载时必然执行、必被覆盖；
> 改后要调用 getter 才算覆盖，而 `WGPUPipelineLayout` 的 getter 只走真 GPU 路径（单测没有轻量入口），
> 未覆盖行因此 +2。本行取**CI 实测值**（本机与 CI 同为 59.9；改动前 CI 实测 60.4）。
> 同批改动的 `event` / `reactivity` 两个包的行覆盖率没有越出 ±0.5 容差（新增的 getter 行被新用例覆盖住了）。

> **`webgpu` 行为什么从 60.0 变成 40.1**（2026-10-05，`caches/*` 的 **30 处 `ChainMap` 缓存 lazy-init**）：
> 这 20 个百分点**不是**「getter 要调用才计覆盖」那类小账（本批 30 处 getter 只值 ~60 行），而是
> **新用例把一批"覆盖率虚高"的文件拉进了真实统计**。
>
> 实测经过（本机，2026-10-05）：
> 1. 在 `WGPUTexture` 构造函数里打点（写文件），跑全量单元测试 ⇒ **命中 0 次**——即
>    `packages/webgpu/src/caches/*` 里那 29 个文件（30 处 `ChainMap` 缓存）**此前没有任何测试真正执行过**；
> 2. 同一份 lazy 化代码、**不放**新增用例 `scripts/test/r2LazyChainMaps.spec.ts` ⇒ 这些文件仍被报成
>    `119/119`、`61/61`、`28/28`（**满覆盖**）、`webgpu` 包行覆盖率 60.5；
> 3. 放回该用例（它直接 `import` 这 30 个类并断言懒分配语义）⇒ 这些文件落到 `17/118`、`23/61`、`11/28`
>    （**函数级真实数据**），`webgpu` 包行覆盖率 40 上下（40.1，取 rebase 到最新 master 后的实测）。
>
> 也就是说：**只有真正执行过的代码才算覆盖**这条常识，在这批文件上此前是不成立的——它们被其它模块
> 间接 `import`，于是被整份算成已覆盖（**虚高**）。新增用例把它们变成"被加载且被部分执行"，
> 虚高的 100% 随之消失，露出 `~17%` 的真身。
>
> ⚠️ **机制归因已在 issue #645 修正**：上面原先写的是"v8 provider 按**模块顶层块范围**把它们整份算成已覆盖"，
> 该归因**不准确**。两条独立最小复现（`%TEMP%` 下，未写入仓库）证明：① `NODE_V8_COVERAGE` 的原始数据是
> **准确的**——只被 `import`、自身不执行的 ESM 模块里，`constructor` / 计算属性 / 未被调用的函数如实报告
> `count=0`，函数块没有被外层吞掉；② `ast-v8-to-istanbul` 的 `convert()` **也是准确的**（转换后
> `constructor` / `compute` / `dispose` 正确落在未覆盖）。所以失真在 **vitest v8 provider 的
> TS / vite transform / sourcemap / istanbul 收集映射链**上，触发条件是「该模块被加载、但这一轮里没有
> 任何代码真正执行」——同一轮里两种形态并存也印证这点（同属 `caches/`、同样被间接 `import` 的
> `WGPUBindGroupLayout.ts` 报 `1/10`，而 `WGPUTexture.ts` 报 `119/119`）。
>
> ⚠️ **「40.1 是这个包的真实读数」这句话已被 issue #645 推翻**（本行原先就是这么写的）：
> 本批只揭穿了 `caches/*` 那一批，实测仍有 **6 个文件 / 265 条语句**保持 100%
> ——`WGPUCanvasContext`（57 条）、`WGPURenderPassColorAttachment`（74）、`WGPUTimestampQuery`（49）、
> `WGPURenderBundle`（34）、`WGPUCanvasTexture`（27）、`WGPUExternalTexture`（24）。
> 它们的 `fnMap` 里是 `_onConfiguration` / `gpuCanvasContext` 这类必须真 GPU 才能走到的入口，
> 且**躲过了 issue #645 原先"语句计数全等"的判据**（spec 访问 getter 打破了语句计数的全等，
> 但没有打破 100%）。准确的说法因此是：**40.1 已消除大部分虚高，但仍偏高——`webgpu` 的真实行覆盖率
> 低于 40.1**；能确定的只是「不是本批造成的质量退步」（同批 `ChainMap` 化本身对覆盖率几乎无影响：
> 不放新用例时 60.5，与改动前的 60.0 同档）。这 6 个文件现在都登记在 issue #645 方案 C 的基线里
> （见本节下方与 §2.1）。
>
> 连带影响：**本批让全局语句覆盖率下降约 1.6 个点**（本机对照：同一份 lazy 化代码，只把新增用例
> 移走时实测 **57.58**、放回用例后 **55.97**——这 1.6 点全部来自"虚高被揭穿"，与 lazy 化本身无关）。
> 55.97 仍高于阈值 54，余量约 **2.0** 点。
> **门槛该不该跟着降**：本批**不动** `vitest.config.ts` 的 54/44/51/54——这次的变化是"虚高被揭穿"而不是
> 真回退，收紧不了也不该放松；若后续再补 webgpu 的用例把真实覆盖率抬上去，再按实测上调。
> **暴露的 R10 缺口**（独立于本批，见 §2.1）：`coverage.include` 的 `all` 语义下，
> "被间接 `import` 但从未执行"的文件会被算成满覆盖，读数**只能上不能下**；
> 判断某个包真实覆盖率时，不能只看这张表。
>
> ✅ **本批（issue #645 方案 C）已把这个缺口变成可见**：新增
> `scripts/check-coverage-inflation.mjs` + `scripts/coverage-inflation-baseline.json`，
> 随 `npm run test:coverage` 进 CI，**新增虚高文件即失败**（判据、实测与接入点见 §2.1）。
> 当前基线 **13 个文件 / 448 条语句**，按包为 `webgpu` 9、`shortcut` 2、`editor` 1、`feng3d` 1
> ——其中 **6 个 / 265 条语句**正是上面那批"躲过旧判据"的 `webgpu` 文件。
> 方案 A（收紧 `include` 语义）与方案 B（#594 的按包阈值）**本批有意不做**，理由见 §2.1。
> ✅ **方案 B 已在本节之后的阶段落地**（issue #594，见 §1.3.1）：先修读数可信（#667 / #693），
> 再在「可信读数」上设按包地板——这正是当时那条「应当在本条之后独立推进」的顺序。
>
> ✅ **issue #667 已修掉根因**（2026-10-05）：`vitest.config.ts` 改用本仓自定义 v8 provider
> （`scripts/vitest-v8-coverage-provider.mjs`），把跨 worker 合并的函数身份从「根 range」改成
> 「**函数名 + 根 range**」，8/13 个虚高文件落回真实值，基线收紧到 **5 个文件 / 44 条语句**
> （剩下 5 个经逐条核实是「函数计数被夸大、语句真实执行」的判据边界；issue #693 给它们补了
> `type: 'function-count-only'`——基线 note 不再写「该文件读数不可信」，改为「函数计数被夸大，
> 但语句 / 行覆盖真实；仅豁免函数维度的失真提示」）。`webgpu` 的真实行覆盖率
> 因此是 **25.9**（不是 40.1、更不是原先声称的 60.x）。

> ⚠️ **在 worktree 里跑覆盖率必须补别名，否则读数会系统性偏低。**
> worktree 的 `node_modules` 常是指向主工作区的 junction，包名导入会被解析到主工作区源码，
> 而 `coverage.include` 是相对本 worktree 的 glob ⇒ 那些覆盖数据被直接丢弃。正确做法：
>
> ```bash
> npm run test:coverage -- --config scripts/vitest.worktree.config.ts   # 仓库根已提供该配置
> ```
>
> 少了它，实测 `feng3d` 会假跌到 **57.1%（68/108 文件）**、`webgpu` 60.1% → 7.1%、全局行 54.2% → 52.8%（issue #492）。
> **注意该配置里必须同时写 `feng3d`（不带 scope 的包名）与 `@feng3d/<pkg>` 两条别名** —— 只写后者时
> `import ... from 'feng3d'` 仍会解析到主工作区，`packages/feng3d/src/index.ts` 会显示 0/111 覆盖。
>
> 补全别名后，本地与 CI 只差 **`path` 一行**（本地 90.9 / CI 90.2）—— 那是**真实的平台差异**
> （路径分隔符相关的分支），**不要按本地读数改这一行**。该行已登记在 `scripts/coverage-by-package.mjs`
> 的 `PLATFORM_DIFFS` 里：本地跑 `--check` 跳过它的**行覆盖率**比对（并打印一行 `ℹ` 提示，不静默），
> CI 上照常比对。**文件数列**与平台无关、本不受这条豁免影响 —— 但**它的漂移只出警告、不阻塞**
> （issue #731 方向 B，2026-10-05）：文件列不一致**必然是"有人加了文件、没同步这张表"**，
> 与"代码坏了"无关；而"文件被漏测"这个真问题由**行覆盖率那一列**抓（少覆盖一个文件，跌幅通常远超 0.5）。
> 继续把前者当失败，只会让每个 PR 都为别人的改动重跑覆盖率、并反复在同一个文件上解冲突
> （#731 实测：一轮里 rebase 了 4 次、改了 5 轮读数，没有一处差异来自该 PR 的改动）。
> 判据仍在：脚本只把漂移打到 stdout 提醒，`problems`（行覆盖率 / 阈值 / 结构）为空才算通过。
>
> **`feng3d` 定位并修复了一个确定性放大器，但 0.7 摆动本身尚未证实被消除（issue #642）**：
> 历史上同一个 commit 的两次 CI run 曾给出 **66.4 / 67.1（摆动 0.7）**，因此该包临时把比对容差放宽到 **0.8**。CI 现已把
> `coverage/` 整份上传为 `coverage-<run_id>-attempt<n>` artifact（quality job 最后一步、
> `if: always()`，见 §2.1 第 21 步），可直接用
> `node scripts/coverage-diff.mjs a/coverage-final.json b/coverage-final.json --package feng3d`
> 按语句命中翻转定位到行。
>
> 2026-12-10 对旧 PR #972 的同一 commit（`c43f30e56bebbbaf1c81b0b83df0e145dfc13453`）
> 重跑并下载 `coverage-48391647978-attempt1` / `coverage-48391647978-attempt2`：
> 两次均为 **68.756%（4628/6731 行、129 个文件）**，`coverage-diff` 报告**全仓逐语句 0 差异**。
> 这说明旧代码在当前 CI 环境也没有复现 0.7，不能把后续 0 差异归因成修复后的因果消除。
> 早先本机降并发复测翻转的行落在 `TransformLayout` 的布局重算体与 `Ticker` 的摘除分支，
> 与帧回调的时序归属方向一致，但仍是关联证据而非根因证明。
>
> 根因放大器是 `TransformLayout.invalidateLayout()` 每次注册新的
> `ticker.onframe(() => updateLayout())` 包装闭包，而 `dispose()` 用 `updateLayout` 的引用摘除，
> 按函数身份比对永远摘不掉这些闭包；回调会活到测试进程结束并跨测试文件执行。
> 现改为可合并的 `ticker.nextframe(updateLayout)` 稳定引用：重复失效只排一帧、`dispose()` 能真正摘除，
> 同时停止布局 effect 并拒绝释放后的再次失效；父级暂缺时只补排有限帧，避免永久逐帧调度。
> 回归测试在旧代码上红（dispose 后位置仍从 50/25 被迟到回调改成 52.5/27.5），修复后绿。
>
> PR #999 上一修订（`d55ac74bd`）的同一 commit 两次 CI artifact 均为
> **69.070%（4714/6825、116/131 文件）**，`feng3d` 逐语句 0 差异；这证明的是
> “当前环境稳定”，不是 0.7 摆动已被因果消除。
> 因此 `PACKAGE_TOLERANCES` 中的 `feng3d: 0.8` 基于当前观测收回默认 **0.5**。
> **回滚路径**：若后续再次出现超过 0.5 的 `feng3d` run-to-run 摆动，恢复 `feng3d: 0.8`，
> 并直接把两次 run 的 artifact、`coverage-diff` 行级结果和新证据登记到本节，不以当前“未复现”覆盖新反例。

往 80% 走的路径（对应已开的 issue）：补 serialization（#103，已完成）、替换占位测试（#104：objectview / terrain / particlesystem / webgpu）、渲染核心补单测（#105：render / materials / shaders / cameras / light）。**上调阈值时同步改本表与本文件 §1 的基线行**——阈值与现状脱节会让门禁变成噪声。

### 1.3.1 按包覆盖率地板（issue #594）

> 现状：✅ 已落地（`scripts/coverage-by-package-floors.mjs` + `scripts/coverage-floors-baseline.json`，挂在 `npm run test:coverage` 末尾，随 CI 第 13 步跑）

**为什么还要第三道门禁**：上面两道都管不住「**某个包单独**下降」——

- 全局四项阈值是**全仓合计**：某个包掉几个点会被其它包的体量平均掉，只要合计仍在 52/42/45/52 之上就不红；
- `coverage-by-package.mjs --check` 只要求 `docs/CI.md` §1.3 的表与实测**一致**：实测掉了**把表同步改低就绿**。它的语义是「文档要跟上」，不是「覆盖率不许降」（issue #594 立项时的原话）。

于是「某个包的覆盖率被吃掉」这件事此前**没有执行者**（`AGENTS.md` §15 元规则针对的形态）。本门禁把它补上：

| 门禁 | 判据 | 某个包掉 0.3 点会怎样 |
|---|---|---|
| `vitest.config.ts` 的全局四项阈值 | 全仓合计 ≥ 52 / 42 / 45 / 52 | 多半**不红**（被其它包平均掉） |
| `coverage-by-package.mjs --check` | §1.3 表与实测一致（行覆盖率 ±0.5） | 红，但**把表改掉就绿** |
| **`coverage-by-package-floors.mjs`（本节）** | **每个包的语句 / 分支 / 函数 / 行都 ≥ 地板 − 隐含容差** | **红；改文档没用** |

**用法**：

```bash
npm run test:coverage                                # 门禁随它一起跑（vitest → 虚高自检 → 按包地板）
node scripts/coverage-by-package-floors.mjs          # 单独判定（等价于上面的末尾一步）
node scripts/coverage-by-package-floors.mjs --list   # 打印「实测 vs 门槛」全表（只读）
```

地板文件 `scripts/coverage-floors-baseline.json` 按包记录四项实测值（`statements` / `branches` / `functions` / `lines`），
与 `--check` 共用 `scripts/coverage-summary-by-package.mjs` 的聚合口径（同一份数字、两套判据）。

**判据**（`scripts/coverage-by-package-floors.mjs` 文件头有完整版）：

1. 门槛 = **地板 − 隐含容差**（默认 **0.2** 个百分点）：**某个包掉 0.3 点必然红**，0.1～0.2 的环境抖动不红。
   这与全局阈值「实测基线向下留余量」是同一口径——作用是**防下降**，不是宣告达标；
2. **新增包**（实测有、基线没有）与**缺包**（基线有、实测没有）都算失败：仓库结构变了要显式复核，
   不能由一条静默 `continue` 吞掉；
3. 覆盖率产物读不到、一个包都没聚合出来、聚合漏包 → 失败（**判据坏了不能平凡通过**，
   与 `scripts/scan-volume.mjs` 同一取向）。

**容差为什么不是 0**：同一份代码跨环境 / 跨 run 有真实摆动（本节上面记录过 `path` 90.9 / 90.2 的平台差异）。
**计时 / 调度敏感**的两个包实测摆得更大，逐指标登记在脚本的 `METRIC_MARGINS`（注释里写着读数出处）：

| 包.指标 | 观测读数（同一 base 三次 + CI artifact + 一次探针 run） | 观测极差 | 登记容差 |
|---|---|---|---|
| `particlesystem.分支` | 61.38（CI）/ 62.05 / 63.17 / 63.62 | 2.24 | 1.4 |
| `particlesystem.行` | 79.71 / 79.80 / 80.14 / 80.14 | 0.43 | 0.5 |
| `particlesystem.语句` | 79.19 / 79.27 / 79.59 / 79.59 | 0.40 | 0.4 |
| `polyfill.分支` | 67.52（三次）/ 66.88（一次）/ 67.52（CI） | 0.64 | 1.0 |
| `polyfill.语句` | 63.46（两次）/ 63.21（两次） | 0.25 | 0.6 |
| `polyfill.行` | 62.43（两次）/ 62.15（两次） | 0.28 | 0.6 |

登记值 = **观测极差的一半 + 0.2**（向上取到 0.1，至少 1.0 倍的观测极差），用来覆盖**未观测到的**抖动；
其余**所有包**与这两个包的其它指标都是默认 0.2（**0.3 点即红**）。这两个包的源码与测试在 rebase 前后没有变化
（新 master 的三个提交只动 `math`、文档与门禁），所以跨 base 的读数可以一起看；其余包在同一 base 的多次测量里**逐位一致**。
代价写在明处：上面几项只能防更大尺度的下跌；要收窄先修用例的时序依赖，**不要**直接改数字。

**维护流程（`--update` 不是一键放宽）**：

1. 覆盖率**有实质变化**（补了用例、加了未测文件、新增/删除包）后，由维护者跑
   `node scripts/coverage-by-package-floors.mjs --update --reason "..."`；
2. `--reason` **必填**（至少 6 个字符），理由写进基线 JSON 的 `history`，在 PR diff 里可见；
3. `--update` **默认只升不降**：任一项比原地板低会被拒绝并列出「跌了多少」；确实要接受下跌
   （例如 #674 把 class 改成工厂闭包、函数分母结构性变大）才加 `--allow-lower`——
   这样「接受一次下降」在评审里是**两处显式改动**（`--allow-lower` 参数 + `history` 里的理由），
   不会退化成一键放宽；
4. 新增包 / 缺包由 `--update` 同步，也记进 `history`；`history` 只留最近 30 条（更早的在 git 历史里）；
5. 用 CI 的覆盖率 artifact 重建地板时加 `--summary <path>`（可重复）：**多份测量时逐指标取最低值**当地板——
   跨环境安全（本 PR 的初始地板就是同一 base 上本机三次实测逐指标取最低值，再叠加下表的逐指标容差）；
   多份测量的包集合必须一致，比对模式只接受一份。

**已知边界**（评估结论的一部分，不要当成 bug 再发现一次）：

- 地板**分不清「新增未测代码」与「质量退步」**：给某个包加未测源码会让该包所有指标下降 → 红。
  这是有意的（新代码应当带测试）；确有例外就按上面的流程登记理由；
- 计时敏感指标只能防大尺度下跌（上表）；收窄需要先让用例确定化；
- 与 #645 / #667 / #693 的虚高门禁是**依赖关系**：本门禁**信任读数**，读数可信由
  `scripts/check-coverage-inflation.mjs` 保证。若读数又整份虚高，地板会把虚高冻成基线——
  所以两条门禁必须同时在 CI 跑（`test:coverage` 里先虚高自检、后地板判定）；
- 地板是**棘轮**：覆盖率上涨后不跑 `--update` 不会自动抬门槛（门槛停在上次实测 − 容差），
  想让它继续收紧就按第 1 步更新。

---

## 2. CI 工作流（`.github/workflows/ci.yml`）

触发：PR、**master 推送**、手动触发。feature 分支推送**不再**触发 `push` 事件——那会与同一提交的 `pull_request` 事件形成两套完全相同的 job（实测同一提交 2 个 run，创建时间相差 5 秒；issue #964）。tag 推送不匹配 `branches`，仍交给 release 工作流，避免同一提交跑两遍。

> **排查：同一 commit 为什么可能一红一绿（先看这条再怀疑自己）**
>
> `master` 的 `push` run 与 `pull_request` run 的**基准不同**：`push` run 只含 master 自身；`pull_request` run 在「本分支 + 最新 master」的合并结果上跑。
> 因此 PR 分支的提交与合并后的 master 可能一个绿一个红——master 上他人新增文件改变了计数/覆盖率（例如 §1.3 的分包覆盖率表、
> `scripts/bundle-size-baseline.json`），而 master 未同步这些文档时尤甚。
> 判断「是不是自己引入的」**必须以 `pull_request` run 或本地 rebase 到最新 master 后的实测为准**：
> 不要拿 master 上 `push` run 的绿论证「与我无关」，也不要拿它的红否定本分支的改动。

### 2.1 质量门禁 job

下表按 [`ci.yml`](../.github/workflows/ci.yml) 的**实际步骤顺序**列出 `quality` job 的门禁（`npm ci` 等准备步骤不列），
「规范」列是它服务的 [AGENTS.md](../AGENTS.md) §15 规范编号。

> **R1–R13 的状态、缺口与执行者以 [ARCHITECTURE_V2.md](./ARCHITECTURE_V2.md) §3.1 现状表为唯一权威**
> （[AGENTS.md](../AGENTS.md) §15 是它的速查副本）。本节只登记「在 quality job 的哪一步跑、跑什么命令、拦什么」，
> 判断与 §3.1 冲突时**以 §3.1 为准**——三处不各写一份互不相同的清单，是本节的写入约定。

| # | 步骤 | 命令 | 规范 | 拦什么 |
|---|---|---|---|---|
| 1 | 代码检查（eslint，零警告） | `npm run lint:ci` | R2 / R4 / R5（自研规则）+ §11.6 只读形状 + R13 纯函数层 | `prelint:ci` 钩子先跑「构建 `eslint-plugin-feng3d`（`dist/` 不在版本控制里）→ `check-math-no-class.mjs` → `check-doc-stale-assertions.mjs`（文档形态 / 计数断言：math README 示例类型检查 + 真跑输出比对、marker 计数与脚本实测一致、API_MIGRATION 形态表自洽，issue #604）→ `check-readonly-array-fields.mjs`（只读形状：属性 + 数组两个维度，issue #605 / #625）→ `check-pure-modules.mjs`（纯函数层，R13）→ `check-register-logic-factory.mjs`（registerLogic 只接受工厂函数，issue #653）→ `check-feng3d-barrel-exports.mjs`（聚合桶可见性，R1 / issue #592）→ `check-global-slot-writes.mjs`（模块顶层给引擎全局槽位赋值，R2 / issue #679）→ `gates:host`（22 条宿主门禁，见 §2.2）→ `check-e2e-thresholds.mjs`（R8 阈值防漂移）→ `check-e2e-golden.mjs`（golden 基线 sha256 清单，禁止无声更新）→ `check-duplicate-implementations.mjs`（重复实现 / 孤儿副本，issue #596，判据见 §2.1.3）→ `check-package-counts.mjs`（包数量写死数字：现状断言比对 `packages/` 实测 + 未登记表述扫描 + 不可换算位置禁写死，issue #593）→ `check-license-compliance.mjs`（#1057 许可与合规基础：Apache-2.0 副本 sha256/大小、MIT 未改动、`THIRD_PARTY_NOTICES.md` 必备字段与逐文件登记、复用文件头修改声明、VM 相关内容商标禁用词 0 命中、本地绝对路径残留、二进制/大资产入库、包许可声明）」，再跑 eslint（覆盖 `packages/` + `scripts/`（含 `scripts/test/`），`--max-warnings 0`；`packages/editor` 走自己的配置，见 §2.2） |
| 2 | 文档相对链接 | `node scripts/check-docs-links.mjs` | ——（文档，非 R 编号） | 仓库内相对链接失效即失败（外链与页内锚点不查） |
| 3 | effect 盘点 | `node scripts/check-effect-inventory.mjs` | R5 | `EFFECT_INVENTORY.md` 与实际 `effect(` 调用点**按文件比对数量**，脱节即失败 |
| 4 | 模块级副作用 | `node scripts/check-module-side-effects.mjs --strict` | R2 | **AST 判据**（issue #614；与第 17 步共用 `scripts/r2-module-scope.mjs`）——模块顶层 / 类 **`static` 字段与 `static` 块** / **模块级调用回调**（含**顶层 IIFE**、多行声明、对象字面量、缩进的顶层块）里的：① 缓存创建（空参 / 只有泛型实参的 `new Map/WeakMap/Set/WeakSet()`，外加**项目自有**的 `new ChainMap()`——`ChainMap` 是 webgpu 的链式字典、不套空参限制）；② 启动型调用（定时器 / rAF / ticker 启动）；③ `globalThis` 写入；④ **模块顶层读取未声明的宿主全局**（`GPUBufferUsage` / `GPUTexture` / `self` / `document` 等，issue #631——黑名单 `HOST_GLOBALS` 实测生成、`typeof` 守卫放行、类型位置 / 属性名 / 文件内同名绑定排除、应用层整类豁免，见下）。**新增即失败**（已实测的存量按 `scripts/toplevel-new-baseline.json` 冻结放行）；应用入口按 `ENTRY_FILES` 清单**整类**豁免 |
| 5 | tree-shaking 产物校验 | `node scripts/check-tree-shaking.mjs` | R2（产物级） | 真打一次包，断言未引用的重量级模块不在产物里，并用「显式引入」的对照产物自证判据有效 |
| 6 | Node import 冒烟 | `node scripts/check-node-import.mjs` | R2（运行时） | esbuild 打包 `feng3d` / `webgpu` / `shortcut` 三个**会被别人 import 的包入口**，在 Node 里 `import` 并断言成功（issue #631）；内置「打包 + import 链路自证」防恒真。静态判据拦不住「宿主全局存在但能力不全」（Node 有 `navigator` 却没有 `navigator.gpu`），只能靠真 import 兜住 |
| 7 | 文档现状标签 | `node scripts/check-doc-status-labels.mjs` | R11 | `FRAMEWORK_DESIGN.md` 每个 `##` 章节必须有 `> 现状：✅/🔶/⬜（证据）` 标签 |
| 8 | 分层依赖 | `node scripts/check-layer-deps.mjs` | R1 | 最底层包（`math` / `reactivity`）的 `@feng3d/*` 依赖白名单 + 无环 |
| 9 | 示例 lint | `npm run lint:examples` | ——（示例纪律，issue #77） | `examples/src/**/*.ts` 零警告；`prelint:examples` 钩子先跑 `check-examples-imports.mjs`（示例入口可解析，见下） |
| 10 | strictNullChecks 独立配置 | `node scripts/check-strict-dirs.mjs` | R6 | `feng3d` / `editor` 走 `tsconfig.strict.json`，本包 `src` 的类型错误必须为 0 |
| 11 | strictNullChecks 包级清单 | `node scripts/check-strict-packages.mjs` | R6 | `scripts/strict-packages.json` 双向校验：漏登记与误关闭都失败 |
| 12 | 依赖方向 | `node scripts/check-layer-direction.mjs` | R1 | 按包级依赖检查分层，存量向上依赖冻结在基线、新增即失败 |
| 13 | 单元测试 + 覆盖率门禁 + **覆盖率虚高自检** + **按包地板** | `npm run test:coverage` | R10 | 全量 **503 个测试文件（499 passed + 4 skipped）/ 5331 个测试用例通过 + 5 skip（合计 5336）**（与 §1 同步，#1059 Phase F-B Phase 2 +2 文件/+19 单测叠加 #1060 Phase F-A +1 文件/+6 单测、#1059 Phase F-A +1 文件/+2 单测、#1059 Phase F-B Phase 1 +1 文件/+12 单测（含 #1119 generation 回绕/导出 smoke 各 1 条）、#212 ORM Cb-null +1 文件/+8 单测、#1060 Phase F-B AVIF 直存 +1 文件/+8 单测、PR #1117 同场景同材质对比 +1 文件/+6 单测后本机全量实测；排除无关 gate spec 为 502 文件（498 passed + 4 skipped）/ 5306 passed + 5 skipped，该 spec 单独 1 文件/25 条；CI Linux 以实际 run 为准），校验四项覆盖率不低于阈值（见 §1.3），**随后**跑 `scripts/check-coverage-inflation.mjs` 拦「被间接 `import` 却从未执行、却被整份算成 100%」的文件（issue #645，新增即失败，见下），**最后**跑 `scripts/coverage-by-package-floors.mjs` 拦「某个包的语句 / 分支 / 函数 / 行跌破地板」（issue #594，**改 `docs/CI.md` 的读数消不掉**，见 §1.3.1） |
| 14 | 分包覆盖率与 §1.3 一致 | `node scripts/coverage-by-package.mjs --check` | R10 | 复用上一步的覆盖率产出与 §1.3 那张表比对，防它悄悄过时（issue #369） |
| 15 | 类型检查 | `npm run types:packages` | R6 | **26 个包**的 `tsc`（各包 tsconfig 为 `noEmit`，故等价类型检查）；同一命令还检查 `webgpu-examples` 与 `feng3d-examples`——`feng3d-editor` 没有 `types` 脚本（它是 `vue-tsc` 的 `type-check`），其类型门禁在 §2.2 的 `check-editor-types.mjs` |
| 16 | 编辑器产物构建 | `node scripts/run-in-packages.mjs build --only feng3d-editor` | —— | 只构建 editor 的 `vite build` 产物，供第 20 步发布预演与工作区污染检查；其余 26 个包的 `build` 与 `types` 同为 `tsc`，已由第 15 步覆盖（issue #964） |
| 17 | 模块级 `new` 存量门禁 | `node scripts/check-toplevel-new.mjs` | R2 | **AST 判据**（issue #614，与第 4 步共用同一份判据实现）下 import 时执行的**全部**模块级 `new`（`export const x = new X()` 声明形式、`new Set([...])` 只读常量集合、库代码单例、类 `static` 字段、顶层 IIFE 里的构造）按「文件::构造器」冻结在 `scripts/toplevel-new-baseline.json`（现 **94** 个组合；#614 的空参缓存欠账已清 7 个键、#624 批次清掉 terrain 的 1 个键、ChainMap 批再清掉 29 个键，见下），**新增即失败**、减少只提示。应用入口按 `ENTRY_FILES` 清单豁免、**不计入基线**，见下 |
| 18 | 纯数据声明式 | `node scripts/check-imperative-construction.mjs` | R3 | 对「纯数据类」名单（`gen-objectview-schema.mjs` 的产物）使用 `new`，且**按导入来源区分**（只有来自 `@feng3d/*` / 裸 `feng3d` / 仓库内 `packages/<包>/src/` 才算引擎侧，issue #586）；基线已归零、新增即失败 |
| 19 | 包体基线与 byte 天花板 | `node scripts/check-bundle-size.mjs` | R9 | 3 档引用面 × raw/gzip 与 `scripts/bundle-size-baseline.json` 比对，超出容忍（+2%）即失败——判据是**改代码**，不是跑一次 `--update` |
| 20 | 发布产物预演 | `npm run release:dry-run -- --force --no-build` | —— | 构建 + `npm pack` + **内容校验**，不发布（`--no-build` 复用第 16 步编辑器产物） |
| 21 | 工作区污染检查 | `git status --porcelain` | —— | 构建若改动了受版本控制的文件则失败 |
| 22 | 上传覆盖率产物（issue #642） | `actions/upload-artifact@v4` | ——（R10 取证用） | 以 `if: always()` 把 `coverage/` 整份（`coverage-summary.json` + 逐语句明细 `coverage-final.json`）上传为 `coverage-<run_id>-attempt<n>`，**失败时也传**——阈值门禁红、前置步骤抛错时，产物才是能解释「为什么红」的唯一证据；它是定位 §1.3 的 `feng3d` run-to-run 摆动的取证入口（判定方法与当前进展见 §1.3）。放在本 job **最后**一步：`always()` 让它在前面任何一步失败时照样执行，位置不影响取证，同时不必重排本表的步骤号 |

**R1–R13 各自对应上面哪一步**（状态 ✅/🔶/❌ 与缺口以 §3.1 为准，此处不重复判断）：

| 规范 | 步骤 | 执行者 |
|---|---|---|
| R1 依赖方向只向下 | 7、11 | `check-layer-deps.mjs`、`check-layer-direction.mjs` |
| R2 零模块级副作用 | 1、4、5、6、17（编辑器侧另见 §2.2） | 规则 `feng3d/no-module-side-effect`（随 lint）、`check-module-side-effects.mjs --strict`、`check-tree-shaking.mjs`、`check-node-import.mjs`、`check-toplevel-new.mjs`、`check-editor-module-effects.mjs`；静态判据的两条 CI 脚本共用 AST 判据层 `scripts/r2-module-scope.mjs` |
| R3 纯数据声明式 | 17 | `check-imperative-construction.mjs`（基线归零、0 处存量；判据按导入来源区分，issue #586） |
| R4 响应式纪律 | 1 | 4 条自研规则（随 lint）；**仍是真缺口**：不识别 `toReactive` / `logic()` 产生的代理，`this.effect(` 不受检 |
| R5 effect 必须注解 | 1、3 | 规则 `feng3d/effect-annotation` + `check-effect-inventory.mjs` |
| R6 可空性显式 | 9、10、14 | `check-strict-dirs.mjs`、`check-strict-packages.mjs`、`types:packages` |
| R7 作用域守卫异常安全 | —— | **无执行者**：`batchRun` / `noMutationCount` 机制已有 `try/finally` 与 API 级回归，但 11 个生产调用点没有逐个异常用例 |
| R8 视觉回归强度 | —— | **像素层未进无 GPU 的托管 CI**（runner 无 GPU、基线与真实 GPU 不可比）；**行为层已进 CI**：`e2e/particlesystem.spec.ts` 挂在 `editor-e2e` job 上，逐个粒子示例校验「运行期无错误」，有 GPU 环境再加「渲染循环在提交帧」；**虚拟几何 e2e（#1063）**挂在 `virtual-mesh-e2e` job 上：无 GPU 的软件 WebGPU 下只严格校验行为层（0 error / 回退状态与预期一致 / 资产 `citadel_128` 或 `world_demo` / 回退提示条），像素基线、画布亮像素与流式收敛/页 CRC 在真实 GPU 上校验（`e2e/virtualMesh.config.ts`，**Phase B 8 场景 / 7 张真实 GPU 基线**：Demo、DemoVisBuffer、DemoOcclusion、Metrics、Streaming、StreamingFallback（行为层）、WorldDemo、WorldDemoFallback；阈值 0.01 无放宽），软件环境记 annotation 跳过；软件适配器判定由共享 `scripts/virtual-mesh-software-adapter.mjs` 提供（去掉裸 `google`，结合 `isFallbackAdapter`，6 条单测）。**资产交接**：`virtual-mesh-e2e` 下载 `virtual-mesh-assets` artifact，经 `verify-virtual-mesh-asset-handoff.mjs` 校验后在浏览器加载 CI 构建的世界包与 VGC1（`e2e/virtualMeshHandoff.spec.ts` 2 用例）。容差在 `playwright.config.ts`（全局 0.01）、`e2e/examples.config.ts`（主集 **5 处**放宽，issue #72）、`e2e/webgpuExamples.config.ts`（收敛到 0.01，仅 `worker` 为 0.1；`playwright.webgpu-examples.config.ts` 默认严格 0，issue #712）与 `e2e/virtualMesh.config.ts`（默认 0.01，放宽上限 1，issue #1063）里；`editor-e2e` 跑的是编辑器产物、不校验容差。**防漂移执行者**：`check-e2e-thresholds.mjs`（放宽项上限 / 中文理由 / 全局默认 / virtual-mesh 清单必须存在且登记页面）+ `check-e2e-golden.mjs`（golden sha256 清单，已含 **7 张**虚拟几何基线，总 205），均挂 `prelint:ci` |
| R9 包体天花板 | 18 | `check-bundle-size.mjs` + `scripts/bundle-size-baseline.json` |
| R10 覆盖率门禁 | 12、13、21 | `npm run test:coverage`（四项全局阈值 + `check-coverage-inflation.mjs` 虚高自检 + `coverage-by-package-floors.mjs` **按包地板**，见 §1.3.1）+ `coverage-by-package.mjs --check`（§1.3 表一致性）+ 上传 `coverage/` 产物（`if: always()`，定位摆动用，issue #642） |
| R11 文档现状标签 | 6 | `check-doc-status-labels.mjs` |
| R12 提交规范 | —— | **有意不设机器门禁**（约定式提交 + PR 评审；提交信息语义无法机器判定） |
| R13 纯函数层 | 1（`prelint:ci` 钩子） | `check-pure-modules.mjs` + `scripts/pure-modules.json`；规范口径见 [CODE_TAXONOMY.md](./CODE_TAXONOMY.md) |

**两条 R2 脚本的分工与重叠**（issue #606 明确，别再有"我以为你管了"的夹缝）：第 4 步只认**缓存形态**
（内置的 `Map/WeakMap/Set/WeakSet` + 项目自有的 `ChainMap`，外加启动型调用 / `globalThis` 写入），
第 17 步兜**其余模块级 `new`**；`new Map()` 这类会**同时**出现在两处报告里，
重叠是**有意**的（去重比漏网好）。**两条的判据现在是同一份实现**（`scripts/r2-module-scope.mjs`，issue #614 抽出）——
原先各写一套的「行级正则 + 行首无空白」已删掉：口径分叉本身就是 #606 / #614 反复出问题的地方。
**存量基线与入口豁免也统一了**：两条读同一份 `scripts/toplevel-new-baseline.json`；
入口定义是 `scripts/r2-module-scope.mjs` 里的 **`ENTRY_FILES` 显式清单**（issue #614：原先只有第 4 步有一条
`ENTRY_FILE` 正则、第 17 步完全没有入口概念，于是示例入口的 `new GUI(...)` 键**默默**进了基线；
现在加/减入口只改这一个地方，两条脚本的读数不可能再分叉）。

**入口清单里是哪三个文件、为什么**（`ENTRY_FILES` 逐条写着理由）：

| 入口文件 | 为什么它可以在 import 时执行代码 |
|---|---|
| `packages/reactivity/examples/index.ts` | 示例集合的**导航页**：模块级构建重定向表（`const validRedirects = new Map()`） |
| `packages/webgpu/examples/index.ts` | 示例集合的**导航页**：同上 |
| `packages/editor/src/vue-app/main.ts` | 编辑器**应用挂载入口**：挂载 Vue 应用、安装 objectview 组件与内置插件 |

清单**刻意不含**单个示例页（`packages/webgpu/examples/src/webgpu/` 各页面的 `index.ts` 等 20 余个文件）：
它们模块级的 `new GUI(...)` / `new Stats(...)` / `new Float32Array(...)`（实测 25 个键）**继续按存量冻结在基线里**。
理由是取向而非偷懒——两条门禁一贯"宁可多报"（#606："去重比漏网好"），而示例页正是 `new AudioContext()`
那类 import 期副作用最容易出现的地方；把它们也豁免掉，等于一次放行 28 个键。
要放宽只需往 `ENTRY_FILES` 加条目（基线会相应减少），但那是**一次需要说明理由的收紧/放宽动作**，
不该由"扫一遍 html 自动推断"悄悄决定。
门禁对清单做**反向校验**：登记项必须存在，过期条目会让脚本失败（漏登记则朝安全侧倒——新入口不豁免、门禁报错）。

**R2 的两处存量单例为什么仍冻结在基线里**（本次复核，不是"忘了改"）：

| 位置 | 形态 | 引用面（本次实测） | 处置 |
|---|---|---|---|
| `packages/event/src/GlobalEmitter.ts` | `export const globalEmitter = new EventEmitter<MixinsGlobalEvents>()` | `globalEmitter` **77 处 / 20 文件**（其中 editor 69 处），并经 `feng3d` 公开入口 `export *` 出去 | 保持冻结，见下 |
| `packages/shortcut/src/WindowEventProxy.ts` | `export const windowEventProxy = new EventProxy<WindowEventMap>(() => …self…)`（**目标已惰性解析**，模块顶层不再读 `self`，见下） | `windowEventProxy` **121 处 / 23 文件**（editor 49、`feng3d/src` 35） | 保持冻结，见下 |

三点理由：

1. **它们不是缓存，是"身份敏感"的对象单例**。`EventEmitter` 的构造会把自己写进三个 `static` 注册表
   （`targetEmitterMap` / `emitterTargetMap` / `emitterListenerMap`），事件路由靠 `instanceof` 与对象身份；
   改成 `getGlobalEmitter()` 这类 getter 函数是**公开 API 变更**（`feng3d` / `@feng3d/event` / `@feng3d/shortcut` 三个包），
   要动约 198 处调用点、编辑器 `resource/template/libs/feng3d.d.ts`（用户脚本用的 API 快照），
   以及按源码文本断言 `globalEmitter.on(` 的 `packages/editor/test/selectionSync.spec.ts`。
2. **只改这两处并不能让模块变成 R2 干净**：`EventEmitter` 的构造会把实例写进三张注册表
   （`targetEmitterMap` / `emitterTargetMap` / `emitterListenerMap`；#614 欠账批已把这三张表**本身**
   改成 lazy-init，见下节），而 `new EventEmitter()` / `new EventProxy(self)` 这个**构造调用**仍然留在
   `GlobalEmitter.ts` / `WindowEventProxy.ts` 的模块顶层——import 期的注册写入还在原地。
   只把 `export const` 改成 `getXxx()` 只是把门禁的键"挪走"，属于**看起来修好了**。
3. 正确修法是设计改动而不是判据补丁：注册表 lazy 化 + getter API + 一个 deprecation 窗口
   （先加 `getGlobalEmitter()` / `getWindowEventProxy()`，`feng3d` 内与 editor 的调用点迁完、发大版本时再删旧导出）。
   `WindowEventProxy` 那条顶层 `self` 还额外让 `@feng3d/shortcut` 在非浏览器环境 **import 即 `ReferenceError`**
   （Node 里 `typeof self === 'undefined'`，那时靠 `vitest.setup.ts` 补全局才跑得起来）——**这一条已在 issue #624 批次修掉**：
   不动 getter API，只把「目标的取得」惰性化（`EventProxy` 接受一个目标解析函数，首次 `on()` / 读 `target` 时才解析），
   `import '@feng3d/shortcut'` 与 `import 'feng3d'` 在 Node v22.23.2 下实测均已不再崩。
   这不改变上表「模块级单例保持冻结」的结论——`new EventProxy(...)` 本身仍是模块级 `new`，只是不再读宿主全局。

门禁在这种情况下**如何认可它**：第 17 步是**存量冻结**策略——基线里的「文件::构造器」视为已知存量放行，
新增即失败、减少只提示。所以这两处**不是白名单豁免**，而是**登记在册的欠账**
（`scripts/toplevel-new-baseline.json`）：清理掉一处就该跑一次 `--update` 收紧，基线**只允许减少**。

**R2 判据已从行级换成 AST（issue #614），覆盖四类盲区；仍有四条明确边界（集中在 §2.1.1）。**

换之前判据是「**行首无空白 = 模块顶层**」+ 单行正则。`scripts/probe-r2-blindspots.mjs`（只读探针，**刻意不进 CI**）
在 `packages/` 下实测：AST 判定「import 时真的会执行」的 `new` 共 **158 处 / 137 个「文件::构造器」键**，
两条行级脚本只能看见 **96 处**（登记的键 90 个）——**漏 62 处**；换算到键，AST 的 137 个键里有 **47 个**
不在原基线里（原基线 90 个键**全部**仍是模块级，没有"行级假阳性"需要顺手收紧）。
处数与键数两个口径不同，差在"同一行里有两个 `new`"这类情况：行级正则一行只取第一个
（`filesystem/examples/src/index.ts` 的 `new ReadFS(new HttpFS(""))` 只登记了 `ReadFS`，
`new HttpFS` 那处"行级看得见、键却没登记"）。
漏的全是缩进造成的：类 `static` 字段 / `static` 块（**42 处**，如 `webgpu/src/caches/*` 的 30 处
`private static map = new ChainMap()`；#614 欠账批清掉 9 处空参缓存后为 **33 处 / 31 键**，
本批（ChainMap）再清掉 30 处 / 29 键后为 **3 处 / 2 键**）、**顶层 IIFE**、**多行声明**（`const x =\n    new Map();`）、
模块级**块 / 对象字面量 / 回调**里的缩进行（`Entity.ts` 对象字面量里的 6 处 `new Set([...])`、
`createTexture.ts` 模块级 `if` 块里的 7 处 `new ImageUtil`）。
现在这四类都在判据内，两条脚本共用一份实现 `scripts/r2-module-scope.mjs`（先例：`scripts/check-editor-module-effects.mjs`）。
**基线因此从 90 个键变成 135 个**（+47 个新登记的键、−2 个入口键）；#614 欠账批清理空参缓存后收紧到 **128**，
rebase 到最新 master 后为 **125**；master 上的 #624 批再清掉 terrain 的 1 个键（125 → **124**）；
本批（ChainMap）`--update` 收紧到 **95**（见下节）。

> **数字校正（#614 欠账批实测）**：上一批文档、提交信息与脚本注释里记的是
> 「159 处 / 138 键 / 行级 97 处 / 旧基线 91 个键 / 新基线 136 个键」，整体**偏大 1**；
> 本批在 `202dbfe47`（#614 判据 AST 化的落地提交）上复算，实测是
> **158 处 / 137 键 / 行级 96 处 / 旧基线 90 → 新基线 135**（"漏 62 处"两端一致，是对的）。
> 已在 `scripts/probe-r2-blindspots.mjs` 头注释、`docs/ARCHITECTURE_V2.md` §3.1 与 `AGENTS.md` 同步为实测口径。
>
> **上一批读数（本机实测，2026-10-05，ChainMap 批 rebase 到**当时**的 master 之后）**：全库 `new` **1400 处** /
> import 期 **115 处（97 键）** / 行级可见 **92 处** / 漏 **23 处** / 基线 **95 键**。
> 上一批记录的是「import 期 146 处（127 键）/ 基线 125」，差额 **−31 处 / −30 键**里
> **−30 处 / −29 键**来自本批的 `webgpu/src/caches/*`（`WGPUBindGroup.ts` 一个文件有两处 `new ChainMap()`，
> 故处数 30、键数 29），剩下 −1 处 / −1 键是 master 上 #624 批清掉的 terrain 键。
> 更早那批 editor/math/polyfill 清理带来的差异（删文件、迁 MathUtil）已包含在上述 146/127 里。
>
> **再复测（issue #652 落地时，同一台机器、同一份脚本）**：全库 `new` **1423 处** /
> import 期 **117 处（96 键）** / 行级可见 **94 处** / 漏 **24 处** / 基线 **94 键**。
> 与上一行的差额（全库 +23、import 期 +2 处 / −1 键、行级可见 +2 处、漏 +1 处、基线 −1 键）
> 来自 master 随后合入的批次（新增 / 删除的模块级 `new`），**不是判据变了**：
> 基线那 −1 键是 `4a0689051`（#278 阶段 4a「资源系统装配显式化」）清掉的
> `packages/editor/src/assets/EditorRS.ts::ReadWriteFS`。两条**独立实现**（门禁脚本与
> `probe-r2-blindspots.mjs`）在"import 期处数"上给出的都是 **117 处**，互相对得上——
> 这正是探针存在的意义（它证明门禁的 AST 层没写错）。

R2 判据的**四条边界**（入口豁免的代价、基线粒度、`module-call-callback` 的保守性、规则层与脚本层的
覆盖差异）集中写在 §2.1.1「已知局限」里，此处不再复述——本节的写入约定是"同一件事不写两份"，
而这份边界清单此前正是被三处注释以「§2.1「已知局限」」的名字引用、却没有对应小节的悬空引用
（issue #652 实测）。


**#614 的空参缓存欠账（本批结清）**

AST 判据一次性暴露出 **12 处**"空参缓存"（本该被第 4 步"新增即失败"拦下，此前一直被行级判据漏掉）。
逐处判定后：**9 处 / 7 个键已 lazy-init**、**2 处 / 1 个键按理由保留**、**1 处确认为假阳性后保留登记**；
基线 **135 → 128**（键减少 7 个，由 `node scripts/check-toplevel-new.mjs --update` 收紧）。
PR 合并前 rebase 到最新 master（a61f05454）时，基线再降到 **125**——另有 3 个键是 master 上其它批次
随文件删除/迁移清理掉的（`editor/src/ScriptCompiler.ts::ScriptCompiler`、`editor/src/assets/NativeFS.ts::NativeFS`、
`polyfill/src/MathUtil.ts::MathUtil`），**不是本批的空参缓存**。

| 位置（基线键） | 处数 | 处置 | 判定理由 / 为什么等价 |
|---|---|---|---|
| `packages/event/src/EventEmitter.ts::Map` | 3 | ✅ lazy-init | 三张注册表都是 `private static`、仅本类内使用 → 换成 `static get` 后**调用点零改动**，不是公开 API 变更；分配时机从 import 推迟到首次访问 |
| `packages/reactivity/src/effect.ts::WeakSet` | 1 | ✅ lazy-init | 暂停标记集合，仅本类内 `add` / `has` / `delete`；首次 `trigger()` 走进暂停分支时才分配 |
| `packages/reactivity/src/property.ts::WeakMap` | 1 | ✅ lazy-init | 目标 → 依赖表缓存，仅本文件用；**保持原有可见性**（模块级 `property()` 函数也要访问它），只把字段换成 `static get` |
| `packages/webgpu/src/caches/WGPUMultisampleState.ts::Map` | 1 | ✅ lazy-init | 实例缓存，`private static`，访问点只有构造器与 `getInstance` |
| `packages/webgpu/src/caches/WGPUStencilFaceState.ts::Map` | 1 | ✅ lazy-init | 同上；该字段原先对外可见，但全仓无外部访问点，`readonly` 语义不变 |
| `packages/webgpu/src/caches/WGPUPipelineLayout.ts::Map` | 1 | ✅ lazy-init | 管线布局描述符缓存，`private static`，只在 `getPipelineLayout` / `getGPUPipelineLayout` 内读写 |
| `packages/webgpu/src/data/Buffer.ts::WeakMap` | 1 | ✅ lazy-init | 缓冲区配置缓存，`private static`，只在 `getBuffer` 内读写 |
| `packages/assets/src/AssetData.ts::Map` | 2 | ⛔ 保留 | **公开 `static` 字段**（用户脚本 API 快照 `packages/editor/resource/template/libs/feng3d.d.ts` 里就是 `static assetMap: Map<any, string>` / `static idAssetMap`）且是**资源登记表**而不是按需缓存；lazy 化必须把它变成 getter，属公开 API 形态变更 → 留在基线，留给专门批次 |
| `packages/webgpu/test_web/index.ts::Set` | 1 | ⛔ 保留（假阳性） | 回调里的局部变量，import 期不执行；理由与处置见 §2.1.1 边界 3 |

7 个已改键的**共同等价性**：改动只把「缓存容器的分配时机」从 **import 期**推迟到**首次访问**，
容器种类、键类型、全部读写点、以及 `destroyCall` 里的清理点都没动；首次访问多一次 `null` 检查，
之后每次访问与改动前完全一致（命中同一个 `Map` / `WeakMap` / `WeakSet` 实例）。
行为回归由新增的 `scripts/test/r2LazyCaches.spec.ts` 守（4 个用例：断言私有存储**调用前为 `null`、调用后非 `null`**、
同一输入两次调用拿回同一实例、监听表照常参与事件路由），读写路径另由
`packages/{event,reactivity,webgpu}` 的既有用例覆盖。

**#614 的 `ChainMap` 欠账（ChainMap 批结清）**

同一次 AST 判据化还暴露出另一类此前**两条门禁都看不见**的模块级分配：`packages/webgpu/src/caches/*` 里的
**30 处 `static map = new ChainMap<...>()`**。`ChainMap` 是项目自有的链式字典、**不是** `Map` / `WeakMap` /
`Set` / `WeakSet`，所以既不在 R2 自研规则的候选名单里、也不在 `check-module-side-effects.mjs` 的"缓存创建"
判据里，只被 `check-toplevel-new.mjs` 的基线冻着（键名是「文件::`ChainMap`」）。
逐处判定后 **30 处全部 lazy-init**（同一种机械改法：`private static _map: ChainMap<...> | null = null`
+ `static get map()` 首次访问创建），基线 **125 →（#624 的 terrain 键）124 → 95**
（处数 30、键数 29——`WGPUBindGroup.ts` 一个文件里有两处），随后 master 上 `4a0689051`
（#278 阶段 4a）又清掉 1 个键（`editor/src/assets/EditorRS.ts::ReadWriteFS`）→ 现为 **94 键**。

> **现状：候选名单已补上 `ChainMap`（本批）**。上面那段是**清欠账当时**的情形；存量清到 0 之后，
> 本批把 `ChainMap` 补进了两处候选名单——
> `scripts/check-module-side-effects.mjs` 的 **`PROJECT_CACHE_NAMES`**（与内置的 `CACHE_NAMES` 分开登记，
> **不套空参限制**：`ChainMap` 未声明 `constructor`、也不存在 `new Set([...])` 那种"只读常量表"用法，
> 所以任何实参形态都判为缓存创建）与自研规则的 **`CACHE_CONSTRUCTORS`**
> （**现在**是 `Map/WeakMap/Set/WeakSet/ChainMap`——`WeakSet` 是 issue #652 补进去的，
> 那次补 `ChainMap` 时规则层只加到了 `Map/WeakMap/Set/ChainMap`，漏了脚本层早就有的 `WeakSet`；
> 两侧现在集合相等且由 §2.1.2 的断言守着）。
> 从那以后新增 `static map = new ChainMap()` / 模块顶层 `new ChainMap()` 会**直接失败**。
> 本批实测：`packages/` 下非 spec 的 `.ts` 里模块级 `new ChainMap()` **0 处**（30 处都在 getter 函数体内，
> 另 5 处在 `.spec.ts` 里、不在扫描范围），基线仍为 **94 键**——**扩名单不产生任何基线变动**。
> **误报面**：判据按构造器**短名**匹配、不看导入来源（`check-imperative-construction.mjs` 原先也是这一局限，
> 已在 issue #586 改为按导入来源区分；本 ChainMap 判据仍是短名），
> 但全仓只有 `packages/webgpu/src/utils/ChainMap.ts` 一处定义，唯一用途就是 `caches/*` 的身份键缓存，
> **没有非缓存语义的用例**，因此**不设任何豁免**。

| 范围 | 处数 | 可见性 | 处置 | 判定理由 / 为什么等价 |
|---|---|---|---|---|
| `packages/webgpu/src/caches/*`（29 个文件） | 30 | 23 处 `private static` / 7 处对外可见（`static readonly`） | ✅ lazy-init | 全部是 `getInstance()` / `getGPU*()` 的**按需缓存**，键含 `GPUDevice` 或数据侧对象、实例在 `destroyCall` 里 `delete` 回同一张表；`private` 的换成 `static get` 后**调用点零改动**；7 处对外可见的经 `git grep` 实测**全仓无任何外部访问点**（只有类内 `map.get/set/delete`），与上一批 `WGPUStencilFaceState` 同判据，`readonly` 语义不变 |

**为什么 30 处都能改（等价性论证）**：

- 只改**分配时机**（import 期 → 首次访问）；容器种类（`ChainMap`）、键元组类型、全部读写点都没动；
- **清理路径**：每个类的 `destroyCall(() => { Xxx.map.delete(key); ... })` 走的是 `Xxx.map` getter，
  而构造器里已经 `Xxx.map.set(key, this)` 走过同一个 getter ⇒ 拿到的是**同一个容器实例**，
  `delete` 落在同一张表上；实例从未创建过时其 `destroyCall` 也不会注册，不产生"提前建表"的新分支。
  `scripts/test/r2LazyChainMaps.spec.ts` 用例 ④ 专守这条（`destroy()` 后 `map.get(key)` 变 `undefined`、再取是新实例）；
- `ChainMap` 以 `WeakMap` 为底，除 `size` 外无全局状态，lazy 化不影响弱引用语义；
- **不动的部分**：`WGPUBindGroup.gpuBindGroupMap`（GPU 侧绑定组缓存，只增不减）与其余 29 处改法完全一致。

行为回归：新增 `scripts/test/r2LazyChainMaps.spec.ts`（4 个用例）——① 30 处私有存储在 import 期都为 `null`；
② 首次访问才建容器且两次访问同一实例；③ 用最小假 device 走 20 个真实入口
（`getInstance` / `getGPUBindGroupLayout` / `getGPUShaderModule` 等），断言同一输入两次调用同一实例、
不同 device 各建一份；④ `destroy()` 后清理路径仍作用在同一容器上。
（`vitest.setup.ts` 不模拟 WebGPU 设备，但这些类的 GPU 调用都在 `computed(...)` 里、是惰性的，
假 device 足够；确需着色器反射的 `WGPUPipelineLayout.getGPUPipelineLayout` 只在 ①② 里覆盖。）

> ⚠️ **别名：本批把 `webgpu` 覆盖率读数从 60.0 打到 40.1** —— 原因与处置见 §1.3 表下方的专门说明
> （**不是** lazy 化本身的开销，而是新用例把一批"被间接 `import` 却从未执行"的文件从**虚高的 100%**
> 拉回真实值），并暴露了 R10 的一条已知缺口。

**R10（覆盖率门禁）的已知缺口（ChainMap 批暴露，独立于 R2）——已由 issue #645 方案 C 接住**

`coverage.include: packages/*/src/**/*.ts` 让"没被任何测试触及的文件"也进分母，但实测发现：
**"被其它模块间接 `import` 过、自身一行都没执行"的文件会被算成满覆盖**。
证据（本机 2026-10-05）：`webgpu/src/caches/*` 那 29 个文件在 `WGPUTexture` 构造器里打点，跑全量单元测试
命中 **0 次**，却被报成 `119/119`、`61/61`、`28/28`（满覆盖）。
后果是这张表**只能上不能下**：一旦有人为这些文件补一个 `import` 它们的用例，读数会"跌"一大截
（60.0 → 40.1），看着像质量退步、其实是虚高消失。

**根因与最终修法**（issue #645 证据 2 + issue #667 定案）：失真不在 v8 的 range 语义
（`NODE_V8_COVERAGE` 原始数据准确），也不在 `ast-v8-to-istanbul` 的 AST 收集（其 `convert()` 准确），
而在 **vitest v8 provider 的 TS / sourcemap 收集映射链**的**具体一步**：**跨 worker 合并 V8 coverage 时丢函数条目**。
`@bcoe/v8-coverage` 的 `mergeScriptCovs` 用「函数根 range」（`ranges[0]` 的 `startOffset;endOffset`）当函数身份，
而 V8 对未执行（未编译 / 已被 flush）的函数只报 function-level coverage，其根 range 会与**别的函数**雷同
（实测 `PointGeometry.ts` 的 `<static_initializer>` 与 `<instance_members_initializer>` 同为 `[889, 4440]`）；
`mergeScriptCovs` 遇到「同根 range 已有 block-level 条目 + 新条目是 function-level」时**直接丢弃**后者，
于是 `count = 0` 的函数消失，剩下的模块顶层 range（count = 模块加载次数）把整份文件算成已执行。
触发条件是「同一模块出现在 **≥2 份** worker 覆盖率数据里」——真实项目必然如此；单跑一个测试文件时
`mergeScriptCovs` 走单元素快路径、不触发合并，读数反而是对的（这正是 issue #645 一度误判
「V8 原始数据准确」的原因）。**最小复现**（issue #667）：两个都 `import '../packages/feng3d/src/index'`
的测试文件，`PointGeometry.ts` 由真实的 `1.56%`（1/64）变成虚高的 `100%`。

✅ **修法（落地物）**：`vitest.config.ts` 把 `coverage.provider` 从 `'v8'` 改成 `'custom'` +
`customProviderModule: './scripts/vitest-v8-coverage-provider.mjs'`——该 provider 继承内置
`V8CoverageProvider`，只把 `mergeScriptCovs` 的分组 key 从「根 range」换成「**函数名 + 根 range**」，
其余逻辑（`include` 语义、istanbul 映射、阈值）完全一致。所以配置一个正则、或只改 `include` 都修不掉根因；
修好后 8/13 个虚高文件落回真实值，基线从 13 个 / 448 条语句收紧到 5 个 / 44 条语句。

✅ **处置：读数自检已落地成门禁**（issue #645 **方案 C**，2026-10-05）

| 落地物 | 作用 |
|---|---|
| `scripts/vitest-v8-coverage-provider.mjs`（**issue #667**） | **根因修复**：自定义 v8 provider，把跨 worker 合并的函数身份从「根 range」换成「函数名 + 根 range」；`vitest.config.ts` 用 `provider: 'custom'` 接入 |
| `scripts/check-coverage-inflation.mjs` | 扫 `coverage/coverage-final.json` 列出虚高 / 函数计数失真文件；**新增即失败**、修好提示收紧。基线条目按 `type` 区分 `inflated`（整份读数不可信）/ `function-count-only`（只有函数计数失真、语句 / 行覆盖真实），`type` 缺失或拼错直接失败（issue #693） |
| `scripts/coverage-inflation-baseline.json` | 存量基线（issue #667 后收紧为 **5 个文件 / 44 条语句**，**全部是 `function-count-only`**——这些文件函数计数被夸大，但语句 / 行覆盖真实，仅豁免函数维度的失真提示）；纯 enum / 常量模块判为 `real-const` 不登记 |
| `vitest.config.ts` 的 `coverage.reporter` 加 `json` | 判据要逐语句 / 逐函数的命中次数（`json-summary` 只有汇总百分比）；产物 7.2 MB / 678 个文件、序列化 <1 s，见 §1.3 与配置内注释 |
| 根 `package.json`：`"test:coverage": "vitest run --coverage && node scripts/check-coverage-inflation.mjs"` | **接入点**（见下） |

**为什么接入点是 `test:coverage` 之后，而不是 `prelint:ci`**：质量门禁 job 的**第一步**就是 `npm run lint:ci`，
而覆盖率产物要到**第 13 步** `npm run test:coverage` 才产生——挂在 `prelint:ci`（`check-math-no-class.mjs` /
`check-readonly-array-fields.mjs` 的既有位置）上，CI 里它**永远**读不到产物、只能跳过，等于没有门禁
（只有本地"先跑覆盖率再跑 lint"才会偶然生效）。挂到 `test:coverage` 之后，产物就在同一条命令里产生、
CI 第 13 步天然会跑到它，而且**不需要改 `.github/workflows/`**（本仓推送凭据没有 `workflow` scope，
见 `AGENTS.md` §16）。等有 `workflow` scope 时，可把它提成紧跟第 13 步的独立步骤（脚本本身无需改动）。

**判据（比 issue #645 原先的判据更准）**：一个文件的**全部函数计数完全相等**（记为 `N > 0`），
且 `N` 等于该文件"**模块顶层语句**"的计数（= 模块加载次数）。要点：

- **为什么盯函数计数**：失真就是把"模块顶层块执行了 N 次"摊到该模块**每个函数**上，
  于是 `constructor` / `_onCreate` / getter 全被算作执行了 N 次；真执行时不同函数的调用次数几乎必然
  互不相同（实测 `packages/math/src/geom/euler.ts` 是 5/6/7/15/16…）。
- **为什么不用 #645 的"语句计数全等"**：① 它会命中大量纯 enum / 常量模块（实测 32 个里 **27 个**是误报，
  那些文件加载即全执行、100% 是真的）；② 它会**漏掉**语句计数被 getter 访问打破、但函数计数仍被整份夸大的
  文件——正是上面那 6 个 / 265 条语句。
- **"模块顶层语句"不靠猜**：用 istanbul `fnMap[i].loc`（函数体范围）**反选**出不在任何函数体内的语句，
  其计数最大值即加载次数。这一步很关键：若拿"全部语句计数的最大值"当加载次数，会把
  `MinMaxCurveVector3.ts`（`getValue` 真被调用 93 次）、`ParticleSystemShapeHemisphere.ts`（真被调用 300 次）、
  `plugins/index.ts`（真被调用 37 次）这类**真执行**的文件误报进来。
- **自动排除纯 enum / 常量**：源码里没有可执行函数体（无 `class` / `function` / 箭头函数 / getter-setter）
  ⇒ 判 `real-const`，不计入虚高清单（但仍统计打印）。

**实测对比**（2026-10-05，`origin/master` `69309811b`，678 个受统计文件）：

| 判据 | 命中 | 其中纯 enum / 常量（误报） |
|---|---|---|
| issue #645 原判据（语句计数全等 = 函数计数全等） | 32 | 27 |
| **本脚本判据（函数计数全等 = 顶层语句计数）** | **13** | **0** |

13 个 / 448 条语句，按包 `webgpu` 9、`shortcut` 2、`editor` 1、`feng3d` 1；
**含 §1.3 点名的全部 6 个漏网文件**，另多抓到 `Keyboard.ts`、`webgpu/src/data/Texture.ts`、
`webgpu/src/data/Buffer.ts`、`WGPUBindGroupLayout.ts` 等同型文件。**已知残留**（有意不追求 100% 精确，
方案 C 本就是"登记 + 复核"）：① 函数计数**不全等**、只有个别函数被夸大的文件（如 `WGPUTexture.ts` 的
`map` / `_writeTextures`）不命中；② `WindowEventProxy.ts`（2 条语句、1 个箭头函数）属边缘命中——
单函数的计数与加载次数同值（该函数基本是真执行），判据无法把它与「函数计数被夸大」区分开。

**issue #667 根因修复后的 5 个残留怎么记**（issue #693 定口径，方案 2）：这 5 个文件
（`Keyboard.ts` / `WGPUBindGroupLayout.ts` / `webgpu/src/data/Buffer.ts` / `webgpu/src/data/Texture.ts` /
`WindowEventProxy.ts`）的**语句 / 分支 / 行覆盖是真实的**，只有函数计数字段被 V8 range 起点与函数声明
起点的偏差夸大成模块加载次数。基线给它们加 `type: 'function-count-only'`，note 统一改为
「函数计数被夸大，但语句 / 行覆盖真实；仅豁免函数维度的失真提示」，不再声称「读数不可信」；
`inflated` 保留给「函数与语句都被整份算成加载次数、整份读数不可信」的条目，`--update` 对新条目
默认填它。方案 1（把「函数体内语句计数 ≠ 加载次数」加进判据）**有意不采纳**：它豁免不了
`WindowEventProxy.ts` 这类边缘命中（函数计数与加载次数同值、基本是真值），更会把 issue #645 型的
真虚高放过去（那些文件的语句计数被 getter 访问打破成互不相同的值，正是旧判据漏检的原因）。
判据与基线的 `type` 语义见 `scripts/check-coverage-inflation.mjs` 头部；判据自检与退出码回归见
`scripts/test/coverageInflation.spec.ts`。

**方案选型**（issue #667）：选 **方案 D（修映射链）**，A / B 均未选：

- **方案 A（去掉 `coverage.include` 的全量语义）**：**修不掉这个问题**——那 13 个文件是被其它模块
  **间接 `import`** 的，本来就在 V8 数据里，去掉 `include` 只会让「完全没被 import 的零测试文件」退出分母
  （全局语句会从 56.44% 跳到 **69.62%**，issue #645 实测：237 个零覆盖文件 / 6137 条语句退出分母），
  虚高文件照样虚高；还会让"新文件没测试"不再可见（那正是当初加 `include` 要防的事）。
- **方案 B（#594 的按包 / 按文件阈值）**：在虚高读数上设阈值 = **把虚高冻结成"不许下降"的基线**，
  反而掩盖问题；它应当在本条（读数可信）之后独立推进。
  ✅ **已完成**：issue #594 已在本条修好读数（#667 / #693）之后落地为
  `scripts/coverage-by-package-floors.mjs`（按包地板，不是按文件阈值），见 §1.3.1。
- **方案 D（修映射链）**：唯一治本，所以选它（落地物见上）。

另：`scripts/coverage-by-package.mjs` 的"文件"列以 `lines.covered > 0` 判"文件已覆盖"，
此前对虚高文件**必然为真**（实测 `webgpu` 的 `58/132` 里有 9 个是虚高文件）。**issue #667 修掉根因后
这一列已可信**：那些文件现在按真实覆盖参与判断，`webgpu` 的文件数仍是 `58/132`，但原因是
`WGPURenderPassColorAttachment.ts` 这类文件**确实有 3 条顶层语句被执行**，不是虚高。脚本里的
`lines.covered > 0` 逻辑**无需改动**，只更新了注释；函数级失真（含修复后残留的 5 个
「函数计数被夸大、语句真实」文件）仍由 `scripts/check-coverage-inflation.mjs` 独立守住。

**另外修掉了探针自身的一处判据缺陷**（本批实测发现）：探针原先的 `ctxOf` 用
`CallExpression.expression === 函数节点` 认 IIFE，而最常见的写法 `(() => { ... })()`
在 AST 里隔着 `ParenthesizedExpression`——于是**带括号的 IIFE 整类被判成"函数体内"**，
探针自称覆盖的"IIFE 盲区"其实一直**没被覆盖**。本批在 `202dbfe47` 上把两份实现都跑了一遍复算：
修正前 **157 处 / 136 键**（漏网 45 键 / 61 处）、修正后 **158 处 / 137 键**（漏网 46 键 / 62 处），
多出来的那一处正是 `packages/editor/src/bridge/EditorBridge.ts:50-60` 的
`const BRIDGE_CLIENT_ID = (() => {...})()`（IIFE 里 `new URLSearchParams(window.location.search)`，import 时真的读 `location`）。
`scripts/r2-module-scope.mjs` 与探针现在共用同一套"剥括号"逻辑；破坏性实验
（`static` 字段 / 顶层 IIFE / 多行声明 / 对象字面量 / 缩进行里的 `new Map()` 各造一个探针）**五类全部 exit 1**。

**探针怎么用**：`node scripts/probe-r2-blindspots.mjs`（`--all` 打印全部条目）——它只读、不写文件、**不进 CI**，
用途是给判据做**独立复核**：判据改完后，它用另一份实现算出与门禁同一批读数（总数 / 每个键），
两边对得上才说明门禁的 AST 层没写错。
**清欠账时也用它**：每清掉一处空参缓存就复算一次，核对"探针报的空参缓存数"与"门禁的基线键数"是否同步下降
（#614 欠账批：12 处 → 3 处、135 键 → 128 键 → rebase 后 125 键；
ChainMap 批：`new ChainMap()` 30 处 → 0 处、`static-field` 盲区 33 处 → 3 处、基线 125 键 →（#624）124 → **95** 键）。

「发布产物预演」这一步的价值：`npm pack` 与 `npm publish` 走同一套打包逻辑，所以能在 PR 阶段就发现「包里少了入口文件」这类**发布成功但完全不可用**的缺陷（见 §4.1 的真实案例）。

`--force` 让「版本已发布过」的包也走一遍打包校验；该参数被限制为只能配合 `--dry-run` 使用（npm 不允许覆盖已发布版本）。

**「示例入口可解析」拦的是什么**：Vite 6 起，dev 启动会按 `build.rollupOptions.input` 扫描全部示例页入口；
**任一示例 import 了引擎不存在的导出**（典型是引擎重构后遗留的旧 API 示例，如
`import { GameObject, Scene, Camera, Renderable } from 'feng3d'`），整个 dev server 会以
`Failed to scan for dependencies from entries` 失败——**所有示例都打不开**，而现场只有 esbuild 的
`No matching export in ... for import "..."`。`scripts/check-examples-imports.mjs` 用一次 esbuild 打包
把同一批入口解析一遍（根级 `examples/*.html` + `src/**/*.html` 里 `<script src>` 引用的脚本，
`out/` 与 `node_modules/` 除外），不需要浏览器即可拦住。根级页面早年漏扫，`examples/webvr_cubes.html`
指向不存在的 `out/vr/*.js` 一直无人报（issue #591 已删除该页并补上扫描范围）。

它**挂在 `npm run lint:examples` 的 `prelint:examples` 钩子上**（根 `package.json`），因此 CI 里
已有的「examples lint」步骤会顺带执行它，无需单独加一步 workflow（对 workflow 文件的改动需要
`workflow` scope 的凭据，这条路径也顺带免掉了那个依赖）。`npm run ci` 里则显式调用同一条命令。

**`examples` 的 vite 配置为什么统一到 `vite.config.ts`**：仓库里曾同时存在 `examples/vite.config.js`
（早期 three.js 风格的构建配置）与 `examples/vite.config.ts`（端口 3000 / `feng3d` 源码 alias /
error-logger 插件）。Vite 的默认配置文件名解析顺序里 `.js` 在 `.ts` 之前，于是 `.ts` 的内容被
整体遮蔽——`npm run dev` 起在 5173、日志插件不生效（`examples/logs/` 不再更新），而
`playwright.config.ts` 的 `webServer.url` 等的是 3000。现在 `dev`/`build`/`preview`
都显式 `--config vite.config.ts`，配置文件只有一个来源。

**workspace 子包一律按源码解析**：`examples/vite.config.ts` 把 `@feng3d/<name>` 解析到
`packages/<name>/src/index.ts`，并用 `optimizeDeps.exclude` 把它们排除出依赖预构建。原因是嵌套的
`packages/<pkg>/node_modules/@feng3d/<name>` 里可能残留历史 npm 安装的**旧 dist 副本**（本仓子包是
源码发布、不构建 dist），它们会遮蔽 workspace 源码，表现为运行时「模块不提供导出 xxx」——
例如 `packages/filesystem/node_modules/@feng3d/polyfill/dist/index.js` 就缺少新版 `__class__` 导出，
会让**所有**示例白屏。

### 2.1.1 已知局限（R2 判据的边界）

> **为什么把这个名字写成正式小节**：`scripts/check-toplevel-new.mjs`、`scripts/probe-r2-blindspots.mjs`
> 与 `docs/ARCHITECTURE_V2.md` §3.1 三处都用「docs/CI.md §2.1「已知局限」」指这段内容，
> 而本文件里此前**没有**这个名字的小节（issue #652 实测）——文字引用不受 `check-docs-links.mjs`
> 保护（它只查仓库内相对链接），标题一改就静默失效。本批把内容集中到这里并给上编号，
> 让那三处引用有落点。

五条边界（都在实测里指得到实例，不是理论）：

1. **应用入口整类豁免**（清单见上表：两个示例导航页 + 编辑器挂载入口），代价是入口页的真副作用一起放行。
   实测一处：`packages/editor/src/vue-app/main.ts:93` 的模块级 `setTimeout(async () => {...}, 0)`（推迟主题初始化）
   ——它在 import 时启动一个宏任务。旧判据同样豁免它（该文件本来就在旧 `ENTRY_FILE` 里），所以本批**没有放松**；
   但换成 AST 判据后这类位置**不会被自动发现**，只能靠 code review。
   **风险边界**：豁免只覆盖清单里的文件，**库代码一律不豁免**——"缓存必须 lazy-init / import 时不要启动 /
   不要写 `globalThis`"这三条对库仍然是硬的。
   **将来若要收紧**（两条都要先改**入口文件本身**，不是改判据）：① 清单只豁免"模块级 `new`"，
   启动型调用与 `globalThis` 写入照旧判——需先把入口页的启动行为改成显式 bootstrap 并被调用；
   ② 取消豁免、把入口页的存量登记进基线。本批不走这两条的理由写在 `ENTRY_FILES` 上方：
   入口页的启动行为本身就是"应用启动"的固有语义，判死后只剩"包一层函数"这种假修法。
   另外清单**刻意不含单个示例页**（25 个 `new GUI(...)` 键继续冻结在基线里），见上面的入口清单小节。
2. **基线的键是「文件::构造器」，不含行号、也不含出现次数**：同一文件里**再加一个同名**构造器
   （如 `EventEmitter` 的第 4 个 `static ... = new Map()`）不会被判失败。想收紧得先把存量清零、再把基线缩到空。
   这一条与第 17 步共享。
3. **`module-call-callback` 是保守判据**：只看"函数表达式被当参数传给某个调用"，不区分那个调用是否**立即**执行回调，
   所以 `document.addEventListener('DOMContentLoaded', () => { const s = new Set(); })` 也会命中
   （实测 `packages/webgpu/test_web/index.ts:423`）。判定做不到精确——`addEventListener` 与 `forEach` 在语法上无区别。
   取向与两条门禁一致：宁可多报。
   **#614 欠账批已核实这一处是假阳性**：`new Set<string>()` 是回调里的**局部变量**（`const allDirPaths = ...`），
   import 期不执行、也不是模块级缓存。处置是**保留在基线里并在此注明**（键 `packages/webgpu/test_web/index.ts::Set`），
   **不改代码**：判据面（"回调是否同步执行"）本来就无法从语法上判定，把它挪出判据只有两条路——
   放松整类保守性，或把该示例页加进 `ENTRY_FILES`（会一次放行该文件的**全部**真副作用，比留一个已在册的键更糟）。
4. **自研规则 `feng3d/no-module-side-effect` 仍不覆盖** 顶层 IIFE 里的 `new Map()` 与类字段初始化器
   （`isModuleScope` 见到 `ClassBody` 或函数节点就放行）——所以第 1 步与第 4/17 步的覆盖**不重合**，
   别拿任一条当作全覆盖。
   **这两条是"能力差集"，`WeakSet` 那条不是**（issue #652 分清）：本批把漏掉的 `WeakSet` 补进了规则层的
   `CACHE_CONSTRUCTORS`，依据是 `f71a074ae` 引入 `WeakSet` 时**只改了脚本层**、提交信息写着
   "判据漏了名字，不是策略有意放过"，而规则层自 `37f68ee41` 建规则起就没动过名单。
   现在规则层 `Map/WeakMap/Set/WeakSet/ChainMap` 与脚本层的 `CACHE_NAMES` + `PROJECT_CACHE_NAMES`
   是**同一集合**，且由机器断言守着（见 §2.1.2）——原先那句「两处名单已同步」只对 `ChainMap` 那批成立、
   `WeakSet` 只在一侧，措辞误导，已随本次修正删掉。
5. **引擎全局槽位赋值曾不在任何判据里**（issue #679 已补）：`FS.fs = …` / `FS.basefs = …` 是**普通赋值**，
   既不落在「缓存创建 / 启动型调用 / `globalThis` 写入」的判据面，也不是 `check-toplevel-new.mjs` 关心的对象
   （它只统计 `new`，不知道「赋给引擎全局槽位」这件事）。现由 `scripts/check-global-slot-writes.mjs` 补上：
   判据层复用 `r2-module-scope.mjs` 的 AST（槽位容器在 `GLOBAL_SLOT_CONTAINERS` 显式登记），带 6 条合成样例
   自检（该报的报、函数体内的不报、名单外的不报）。**两处存量已随 #679 收尾清零**（基线 `entries` 为空；
   脚本对空基线有专门分支，仍是「新增即失败」）：`ReadFS.ts` / `HttpFS.ts` 的模块顶层赋值改成入口
   显式调用 `installReadFS()` / `installHttpFS()`（`packages/filesystem/src/install.ts`；运行形态入口
   `packages/editor/src/run.ts` 与项目模板 `app.js` 各调一次）。
   **仍有的边界**：判据只认「名单内的容器 + `X.y = …` 形式」——`Object.assign(FS, …)`、`FS['fs'] = …`、
   `FS.fs` 的**读**一律不查（读不是副作用）。

6. **「模块顶层读取宿主全局」判据的边界（issue #631）**：判据只认**黑名单**（`HOST_GLOBALS`，
   实测 Node v22.23.2 下 `typeof === 'undefined'` 的浏览器 / WebGPU 全局），所以——
   - **漏**：不在名单里的宿主全局（Electron / 小程序 / Deno 的特有全局）不会被判；
   - **漏**：「宿主全局存在但能力不全」不在判据面（Node 21+ 有 `navigator` 却没有 `navigator.gpu`；
     把 `self` 指向 `globalThis` 后 `self.addEventListener` 仍不是函数）——这类由**第 6 步**的
     `node scripts/check-node-import.mjs` 兜住：esbuild 打包三个包入口后在 Node 里**真 import**；
   - **放行**：`typeof X` 守卫（`if` 与三元两种形态）内的同名读取整体放行，**不做数据流**；
     `if (typeof X === 'undefined') return;` 之后的模块级读取仍会报（需人工改守卫写法）；
   - **排除**：在本文件内**任何位置绑定过**同名标识符时，整个文件不判该名字（词法判据不做作用域分析）；
   - **豁免**：`ENTRY_FILES` / 各包 `examples/` / `webgpu/test_web/` / `editor` 应用包整类放行
     （本批实测豁免 90 处），库代码**不豁免**（`packages/ui` 也在其中——本批把 `TextMetrics._canvas`
     的 static IIFE 改成惰性 getter 才清零）；
   - 名单**随 Node 版本演进要复测**：脚本自检会对每一项断言「当前 Node 下仍 `undefined`」，
     某项已存在即 exit 1（不静默放松判据）。**这条实测断言只在脚本自检里跑**——单测进程由
     `vitest.setup.ts` 往 `globalThis` 注入浏览器 / WebGPU 全局，在单测里实测会假红（CI 实测 13 项）。

### 2.1.2 门禁自身的回归测试、名单一致性与扫描量自证（issue #652）

R2 的四层判据此前**既无判据单测、也无任何自检**。#652 的破坏性实验证明后果是真的：
把共用判据层 `scripts/r2-module-scope.mjs` 的 `effectiveParent` 打回"不剥括号"（**一处改动**），
两条 R2 门禁**都 exit 0**，`check-toplevel-new.mjs` 还把消失的键读成
「有 1 个存量已被清理，可以跑 `--update` 收紧基线」——**判据 bug 被伪装成存量清理**，
照做会把欠账永久移出门禁视野。本批补三层（**都不动现有判据逻辑**）：

| 层 | 位置 | 守什么 | 覆盖的失效模式 |
|---|---|---|---|
| 判据层单测 | `scripts/test/r2ModuleScope.spec.ts`（74 条 `it`） | 4 类模块级上下文的分类、**顶层 IIFE 的剥括号**、入口清单反向校验、基线读取、`collectModuleLevel*` 的收集口径（每个上下文都有正/反例）、**宿主全局读取判据（issue #631）**的黑名单内容与豁免面 | 判据形状写错 |
| 脚本内联合成样例自检 | `check-module-side-effects.mjs`（28 条）、`check-toplevel-new.mjs`（12 条） | 合成片段直接喂进判据，"该报的报、不该报的不报"；**启动时先跑、失败即 exit 1**（`--update` 之前就拦下） | 改判据时手滑 / 单点回归 |
| 名单一致性断言 | `check-module-side-effects.mjs` 启动时（`checkCacheNameLists`） | 脚本侧 `CACHE_NAMES` / `PROJECT_CACHE_NAMES` 与规则层 `CACHE_CONSTRUCTORS`、`check-editor-module-effects.mjs` 的 `MUTABLE_MODULE_CACHE` **集合相等**；不一致即 exit 1 并打印两侧差异 | #606 / #647 反复踩的名单漂移 |

**⚠️ 脚本内自检的局限（如实写清，别当万能）**：自检与被测判据**同文件同进程**，判据写错时自检会
**一起错**——它发现不了"两处都错"（判据与自检共享同一个错误理解，例如两边都以为"不剥括号"才对）。
它防的是**单点回归**；判据形状本身靠 `scripts/test/r2ModuleScope.spec.ts`（独立文件、独立进程、断言的是行为）。
`scripts/probe-r2-blindspots.mjs` 的 `CACHE_RE` **刻意不在名单比对的范围内**：它要冻结历史读数，
跟着门禁一起改会让"上一批 / 这一批"的读数不可比（理由见该脚本文件头）。

#### 做法 3：扫描量自证（issue #652）

上面三层守的是「判据形状」与「名单漂移」，但它们都**默认判据扫到了东西**。
`scripts/check-*.mjs` 大多是「遍历文件 / 包 / 规则 → 收集命中 → 集合为空即通过」，
扫描根被改名 / 移走时判据本身**不会变红**（集合本来就空），上面三层也照样绿。本批把它变成硬断言：

| 脚本 | 自证的量 | 判据 |
|---|---|---|
| `check-layer-direction.mjs` | `packages/` 下带 `package.json` 的 workspace 包数；`package.json` 解析失败数 | 包数 ≥ 1；解析失败数 = 0（原来 `catch` 后静默 `continue`） |
| `check-module-side-effects.mjs` | `collectTsFiles(packages/)` 扫到的文件数 | ≥ 1 |
| `check-toplevel-new.mjs` | 同上 | ≥ 1 |
| `check-imperative-construction.mjs` | `SCAN_DIRS` 下实际扫到的 `.ts` 文件数；`DATA_TYPE_SCHEMA` 顶层键数 | 两者都 ≥ 1（**命中数为 0 是合法状态**——基线 `entries` 本就为空） |
| `check-math-no-class.mjs` | `packages/math/src` 下的 `.ts` 文件数 | ≥ 1（命中数为 0 是终极目标，不是异常） |
| `check-readonly-array-fields.mjs` | `packages/*/src` 下的 `.ts` 文件数 | ≥ 1（存量 16 处是合法状态） |
| `check-effect-inventory.mjs`（第二批） | `packages/` 下收集到的 `.ts` 文件数（R5） | ≥ 1（原判据扫到 0 个时 problems 为空 → 静默通过） |
| `check-editor-module-effects.mjs`（第二批） | `packages/editor/src` 下 `.ts` 文件数（R2 编辑器侧） | ≥ 1 |
| `check-docs-links.mjs`（第二批） | `walk(ROOT)` 扫到的 `.md` 文件数（§14） | ≥ 1（0 个时 broken 为空 → exit 0） |
| `check-strict-packages.mjs`（第二批） | `packages/*` 下带 `tsconfig.json` 的包数（R6） | ≥ 1 |
| `check-register-logic-factory.mjs`（第二批） | 各包 `src`/`test` + `examples/src` + `test` 下 TS 文件数（#653） | ≥ 1 |
| `check-examples-imports.mjs`（第四批） | html 入口页数（根级 `*.html` + `src/**/*.html`）；html 引用到的**可解析**脚本入口数 | 两者都 ≥ 1（0 个时 `problems` / `entries` 同时为空 → 打印「检查通过」） |
| `check-package-counts.mjs`（issue #593） | `packages/` 下的包数；`SCAN_FILES` 文件数；扫到的「N 个包」表述数 | 包数 ≥ 20；文件数 ≥ 6；表述数 ≥ 8（自带阈值，与 `scan-volume.mjs` 同思路、未接它）——扫描根改名 / 正则写坏时判据会平凡通过 |
| `check-duplicate-implementations.mjs`（issue #596） | `packages/*/src` 下实际扫到的源码文件数 | ≥ 1（空集合会让判据 3 / 4 平凡通过） |

- 公共判据 `scripts/scan-volume.mjs`：`describeScanVolume`（纯函数）+ `assertScanVolume`（不达标即 exit 1）。
  阈值优先表达「**应为正数**」（`min` 默认 1），**不写死具体数字**——具体数字会随仓库变大而过期；
- 判据层用例 `scripts/test/scanVolume.spec.ts`（27 条）：纯函数分支 + 子进程断言「扫到 0 个 → 退出码非 0」
  + **合成临时仓库**跑 8 个真实脚本（空 `packages/`、空 `packages/editor/src`，以及把
  `check-docs-links.mjs` 复制进不含 `.md` 的目录）+ 11 个脚本的接线断言。第二批新接的 5 个
  断言都排在**读清单 / 基线之前**，于是空扫描根就能干净驱动，测试不必铺那些产物；
- **不适用 / 已有自证**（逐条核实过，不是漏做）：`check-layer-deps.mjs`（读固定清单，读不到 `package.json` 直接抛错，
  走不到空集合分支）、`check-tree-shaking.mjs`（已有「显式引入 `@feng3d/terrain` 后产物必须含 `TerrainGeometry`」
  的方法自证）、`check-runtime-half-deps.mjs`（扫到 0 个是合法状态，注释已写明理由）、
  `check-pure-modules.mjs`（登记项下没有 `.ts` 已判失败）、`check-editor-publish-files.mjs`
  （已有「扫到了运行时才取的仓库内路径（否则这条检查是空转）」）；
- **第一批**做了 R1 / R2 / R3 三个"机器执行者"族里危害最大的 6 个（元规则点名保护率最低的一组）；
- **第二批（本批）补上 5 个**已确认「有目录遍历、集合为空即静默通过」的欠账（即上表标「第二批」的行）：
  `check-effect-inventory.mjs`（R5）、`check-editor-module-effects.mjs`（R2 编辑器侧）、
  `check-docs-links.mjs`（§14 文档链接）、`check-strict-packages.mjs`（R6）、
  `check-register-logic-factory.mjs`（#653 的工厂形态，已有判据自检、无扫描量自证）；
- **第四批（本批）补上 1 个**：`check-examples-imports.mjs`（示例入口扫描）。它的「入口数」断言刻意排在
  `problems` 为空时才跑——否则「html 引用的脚本不存在」会被扫描量自证抢先盖住，读者看到的就不是真原因；
- **仍欠账**：全仓现 **51 个** `check-*.mjs`，已接扫描量自证的 **13 个**；其余约 38 个尚未逐条核实
  是否存在同类空集合分支（全量清单见 issue #652）。

#### 做法 4：退出码回归（临时仓库 + `spawnSync`）

判据层单测（`scripts/test/r2ModuleScope.spec.ts`）与脚本内的合成样例自检都**在各自进程里**断言判据结果，
**不经过 `process.exit`**；`scripts/test/scanVolume.spec.ts` 的合成 cwd 也只证明了「扫描量自证」这一条退出码。
于是「判据命中 → 真的 `exit 1`」这条接线此前只能靠人读代码。第一批新增
`scripts/test/gateExitCodes.spec.ts`（初始 7 条，现 **21 条**），用 `mkdtempSync` 造临时仓库 +
`spawnSync(process.execPath, ...)` 跑完整脚本：

| 脚本 | 用例 | 断言 |
|---|---|---|
| `check-module-side-effects.mjs` | 模块级 `new Map()` / 函数体内 `new Map()` / 违规但不带 `--strict` | `--strict` 违规 exit 1；干净 exit 0；默认模式只报告、exit 0（CI 用的正是前者） |
| `check-toplevel-new.mjs` | 模块级 `new Wrapper()` / 函数体内 `new Wrapper()` | 违规 exit 1、干净 exit 0（存量冻结基线） |
| `check-math-no-class.mjs` | 新增 `export class Vector3` / 普通 `export const` | 违规 exit 1、干净 exit 0 |
| `check-layer-direction.mjs`（第二批） | 向下依赖 / 向上依赖 / 未登记包 / 坏 `package.json` | 干净 exit 0；新增向上依赖、未登记包、解析失败都 exit 1 |
| `check-layer-deps.mjs`（第二批） | 干净依赖图 / math 依赖 `@feng3d/objectview` / feng3d 反向依赖上层扩展 / 上层扩展缺 `feng3d` 声明 | 干净 exit 0；三处倒置都 exit 1 |
| `check-pure-modules.mjs`（第二批） | 干净登记项 / `import @feng3d/reactivity` / 清单登记项不存在 | 干净 exit 0；依赖命中与清单腐化都 exit 1 |
| `check-doc-status-labels.mjs`（第二批） | 合法标签 / 章节缺标签 / 全文无 `## ` 章节 | 干净 exit 0；两类判据命中都 exit 1 |
| `check-duplicate-implementations.mjs`（issue #596） | 根 `src/` / 同名 feature 文件 / 白名单 / 孤儿目录 / barrel 误报 / 同内容警告与 `--strict-identical` / `--self-test` / `--root` 非仓库根 | 根 `src/`、同名重复、孤儿目录、同内容超阈值都 exit 1；正常树、白名单、barrel 同名 exit 0；`--root` 指向非仓库根 exit 1 |

**第三批（issue #652 收尾）**：补上 R1 三件套里**唯一仍 0 覆盖**的 `check-feng3d-barrel-exports.mjs`
（判据单测 / 内联自检 / 退出码 / 扫描量自证四类都没有）。新增 `scripts/test/feng3dBarrelExports.spec.ts`（8 条）：
该脚本的 `ROOT` 取自 `import.meta.dirname` 的上一级、`cwd` 驱动不了，所以用例把它**原样复制**进
`mkdtempSync` 临时仓库再跑真实子进程；覆盖三条判据（未声明导出 / 重复导出 / 声明了却漏出桶）、
两条白名单反向校验、空桶自证与 `export * as ns` 形态。

**第四批（issue #652 剩余缺口）**：按「R 族优先 + 易漂移的名单 / 统计类」再补 9 个脚本、**60 条**用例
（另有 `scripts/test/scanVolume.spec.ts` 的接线断言 +1），全部走「合成仓库 + 真实子进程」，
**不改任何判据逻辑**（唯一的生产改动是给 `check-examples-imports.mjs` 接上扫描量自证）：

| 脚本 | 规范 / 主题 | 用例 | 断言 |
|---|---|---|---|
| `check-readonly-array-fields.mjs` | R2 / §11.6 | 7 | 属性维度、数组维度、`__type__` 接口、`Writable*` 豁免、基线冻结、基线缺失 |
| `check-register-logic-factory.mjs` | R3 / #674 | 6 | class Logic、`as` 断言、`xxxLogicProto`、`createLogicProto`、`--self-check` 接线 |
| `check-global-slot-writes.mjs` | R2 / #679 | 5 | 模块顶层槽位赋值、函数体内放行、名单外容器、基线冻结、基线缺失 |
| `check-strict-packages.mjs` | R6 | 6 | 登记却关着、开了没登记、清单项不存在、豁免项已开、JSONC `tsconfig` |
| `check-strict-dirs.mjs` | R6 | 6 | 白名单内计数、`packages/<pkg>/src` 前缀、跨包同名目录不计入、混合输出、无错误行 |
| `check-e2e-thresholds.mjs` | R8 | 9 | 中文理由、主集 5 / webgpu 1 的上限、全局默认、0.01 边界、全局缺失 |
| `check-bundle-size.mjs` | R9 | 8 | 2% 容忍边界（±1 字节）、gzip 维度、缺档、基线缺失、`--report` / `--update` |
| `check-doc-workflow-refs.mjs` | 文档 / 统计 | 9 | 越界 / 空行引用、`gates:host`（「共 N 条」与「N 条宿主门禁」两种写法）与 `prelint:ci` 条数断言、§2.1 命令空转、两条空转自证 |
| `check-examples-imports.mjs` | 示例入口 | 5 | 入口页缺失、入口不存在、导出不存在、扫描根为 0、入口数为 0 的扫描量自证 |

**issue #604 追加**：`check-doc-stale-assertions.mjs`（文档形态 / 计数断言）由
`scripts/test/docStaleAssertions.spec.ts` 守 **15 条**用例——marker 解析 / 计数比对 / 必需键缺失、
math README 示例抽取（注释剥离、期望输出）、API_MIGRATION §9 形态表自洽、真仓库入口 exit 0。

- 三个新文件按**驱动方式**分组：`gateExitCodesCriteria.spec.ts`（AST 判据族）、`gateExitCodesRoster.spec.ts`
  （名单 / 统计类）、`gateExitCodesStubs.spec.ts`（外部工具桩）；
- `check-strict-dirs.mjs`（tsc）与 `check-bundle-size.mjs`（esbuild）的外部工具用**桩**替换：用例把脚本
  复制进临时仓库，`node_modules/typescript/bin/tsc` / `node_modules/esbuild` 由用例提供（分别回放
  `FAKE_TSC_OUTPUT` / 按 `FAKE_ESBUILD_SIZES` 生成字节数）。**被测的仍是脚本自己的分类、计数、天花板
  与基线读取**；外部工具的真实行为由 CI 的 `gates:host` / `prelint:examples` 覆盖；
- 临时仓库清理带 `maxRetries`：Windows 上子进程（含 esbuild 服务）刚退出时目录句柄可能还挂着（`EBUSY`），
  不重试会「断言全对、却死在清理上」——那是纯粹的假红；
- **破坏性验证（本批逐条实测）**：逐个把判据改坏一处（`if (false && …)` / 恒 `true` / 天花板 `+100000`），
  9 个脚本对应的用例**全部变红**（变红 1–6 条不等，逐条结果见 PR 正文）；`git status` 确认全部还原。

临时仓库里要铺的**启动前置**（与判据无关）：`ENTRY_FILES` 的 3 个应用入口
（R2 两条脚本的 `missingEntryFiles` 反向校验）、空基线，以及 `check-module-side-effects.mjs`
名单一致性断言要读的两份对侧名单文件——**原样复制**而不是在测试里再写一份，避免测试变成
「第四份名单」（真实仓库改名单时它跟着变，`WeakSet` 那类漂移不会从后门回来）。

**破坏性验证（第一批实测）**：把 `isCacheCreation` 改成恒 `false`（一处改动）后，
该组 3 条用例立刻变红——判据漏报会被退出码用例抓住，而不是静默全绿。

**第五批（issue #652 剩余缺口：活体验收类）**：前四批覆盖的是「合成仓库 + 静态源码」判据；本批把
**活体验收类**里能稳定在 CI 复现「改坏即红」的 **8 个**补上（其余 5 个见下），新增
`scripts/test/gateExitCodesAcceptance.spec.ts` **19 条**，**判据逻辑零改动**（唯一的门禁脚本改动是等待方式，见下）：

| 脚本 | 判据落点 | 用例 | 驱动方式（不改生产脚本） |
|---|---|---|---|
| `check-editor-host-config.mjs` | 三层叠加 / 深合并 / 坏层 | 2 | 复制真实 `hostConfig.mjs`，只把深合并改成浅合并 |
| `check-editor-workspace.mjs` | 项目目录路径边界 | 2 | 复制真实 `projectWorkspace.mjs`，只放开 `..` 越界判据 |
| `check-editor-plugin-tree.mjs` | 卸载后定时器 / 监听真的停 | 2 | 复制真实 `pluginTree.mjs`，让 `unload` 不 dispose fiber |
| `check-runtime-artifact.mjs` | 未启用插件不进产物 | 2 | 假 esbuild 故意把两份标记都打进产物 |
| `check-editor-types.mjs` | editor / 主仓 / 未知来源三分类 | 5 | 假 `npm.cmd` 回放不同形状的 tsc 输出（含「非 0 退出但没有 `error TS` 行」） |
| `check-editor-host-options.mjs` | 命令行显式 > 配置文件 > 缺省 | 2 | 假宿主只回放启动日志（端口与层序都故意给错） |
| `check-bridge-relay.mjs` | 派发即移除 / 定向投递 / 长轮询 | 2 | 假宿主复用真实协议端点，只给「派发即移除」留幽灵副本 |
| `check-editor-host-batch.mjs` | 批量与逐个一致 / 越界逐条拒绝 | 2 | 假宿主回放 `readMany`，只放开越界边界 |

- **输入 / 条数自证（防「扫到 0 个静默通过」）**：这类脚本结尾是 `if (failed > 0) exit 1`；若判据
  被整段删掉，`total = 0, failed = 0` 照样打印 ✅ 并 exit 0。本批每条用例都用 `expectCheckCount()`
  解析脚本结尾的「共 N 项」，断言条数不低于实测下限（19 / 25 / 14 / 11 / 5 / 14 / 10），
  判据被删空或循环体变成 0 次都会红；`check-editor-types` 没有条数汇总，改用「非 0 退出但没有
  `error TS` 行」这条负例证明它不会把空输入当通过。
- **真仓库绿底**：8 个脚本各有一条「真仓库 → 退出码 0」用例（跑真实宿主 / 真实产物），
  证明红不是假红；它们与 CI 的 `gates:host` 同源。
- **唯一的门禁脚本改动：等待方式（不是判据）**：`check-editor-plugin-tree.mjs` 的三处固定窗口
  （`sleep(120)` / `sleep(150)` / `sleep(80)`）改成 `waitFor(条件, 超时)` 轮询——CI 负载下 120ms
  窗口会偶发只跑到 1~2 次 tick，导致「真仓库绿」用例随机红（issue #652 评审实测 8 次里 2 次）。
  判据强度不降：定时器仍要求 `> 3` 次；卸载后仍在 **300ms 观察窗口**内真断言「一次增长都没有」；
  dispose 前先等到 tick 真的跑起来（否则"停了"是空断言）。
- **破坏性验证（本批逐条实测）**：逐个把 8 个脚本的一条判据改成恒 `true`（`check-editor-types` 改
  `if (false && …)`），对应用例 **8/8 变红**，随后 `git checkout` 全部还原（`git status` 干净）。
- **仍未覆盖的 5 个（有意不做，不是漏做）**：

  | 脚本 | 不做的理由 |
  |---|---|
  | `check-editor-boot.mjs` | 判据全在「宿主按插件配置生成入口图并注入 HTML」，要红就得连入口图生成与静态服务一起伪造，等于写第二份实现 |
  | `check-editor-host-methods.mjs` | 判据是 `host.workspace.*` 的真实 HTTP 行为（越界 / 批量 / 原样报错），伪宿主等于重写被测实现 |
  | `check-editor-project-build.mjs` | 判据是真子进程构建 + 取消 + WS 事件推送，依赖真宿主与 `ws` 通道（部分覆盖：其构建/取消语义另有 `projectBuild` 相关单测） |
  | `check-editor-project-publish.mjs` | 判据是真 `npm run build` + esbuild 产物 + 启用集过滤，依赖真宿主与项目构建 |
  | `check-bridge-socket.mjs` | 判据是 WebSocket 推送 / 积压 / 版本协商，需真 WS 服务端（部分覆盖：协议纯函数层已有 `bridgeSecurity.spec.ts` 等） |

  这 5 个的**真实行为**仍由 CI 的 `gates:host` 每次运行覆盖；本批只补「判据被删 / 被放宽时会红」
  这一层，不把伪宿主做成第二份实现——伪实现一旦漂移，反而会制造「以为测了、其实测的是假货」。
- **仍欠账**：全仓 `check-*.mjs` 现 **48 个**，有退出码回归的 **25 个**（第一至四批 17 + 本批 8），
  仍 **0 覆盖 3 个**（`check-editor-boot` / `check-editor-host-methods` / `check-editor-project-publish`），
  仍 **部分覆盖 2 个**（`check-bridge-socket` / `check-editor-project-build`）；其余 18 个靠判据单测 /
  脚本内自检 / 扫描量自证保护。

#### 第二批：入口守卫 + 判据函数导出（R1 / R13 / R11，issue #652）

第一批（以及测试文件全量）只覆盖到 R2 与少数脚本的「判据 → exit code」；其余 `check-*.mjs` 仍是
「模块顶层直接执行 + `process.exit`」，`scripts/test/` **连 import 都做不到**——判据漏报时，
在真仓库上跑一遍当然也是 exit 0，恰好发现不了（这正是 issue #652 的原始症状）。

第二批把 R1 / R13 / R11 的 4 个脚本改成「判据纯函数 + `main()` + 入口守卫」：

| 脚本 | 导出的判据函数 | 判据层用例 |
|---|---|---|
| `check-layer-direction.mjs`（R1） | `collectPackages` / `collectLayerViolations` / `diffAgainstBaseline` | 向上依赖报出、向下放行、未登记包报出、基线冻结语义（新增 vs 已清偿） |
| `check-layer-deps.mjs`（R1） | `judgeLayerDeps`（输入是已解析的 `package.json` 对象） | math 倒置、白名单放行、feng3d 反向成环、上层扩展缺声明、缺输入不静默通过 |
| `check-pure-modules.mjs`（R13） | `judgePureModules` / `collectModuleSpecifiers` / `collectTsFiles` | 五类模块说明符都要收集、命中带文件行号、动态 import / require 同样命中、清单腐化与空目录报出 |
| `check-doc-status-labels.mjs`（R11） | `checkStatusLabels(text, file)` | 合法标签、缺标签、缺状态符号、缺证据、标签超 3 行、无 `## ` 章节 |

- **入口守卫**统一为 `if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();`
  ——只有直接运行脚本才执行 `main()`，被 `scripts/test/` import 时零副作用；CLI 行为与退出码不变；
- 判据层单测 `scripts/test/gateCriteriaUnits.spec.ts`（27 条）直接 import 上面的函数喂正 / 反例。
  它与 `gateExitCodes.spec.ts` 互补：单测便宜、分支多；退出码用例证明判据结果真的接到了 `process.exit`
  （判据若被改成「只打印、不退出」会先红）；
- `check-pure-modules.mjs` 的 `ROOT` 同时从「脚本自身位置」改成 `process.cwd()`（与其它门禁一致），
  否则 `spawnSync` 在临时仓库里驱动不到它——它的 `import ts from 'typescript'` 仍按脚本位置解析，
  所以临时 cwd + 真脚本能正常跑；
- `check-imperative-construction.mjs`（R3）**已有** issue #586 的 `scripts/test/imperativeConstruction.spec.ts`
  （8 条真实子进程用例），本批只核对覆盖、不重复补；
- **破坏性验证（第二批实测）**：分别把 `if (toLevel > fromLevel)` 与 `if (forbidden[specifier])`
  改成恒 `false`（各一处改动），对应判据单测与退出码用例**各红 2 条**（`31 通过 / 2 失败`），恢复后回到 `33 通过 / 0 失败`。
- **仍欠账**：全仓 `check-*.mjs` 现 **51 个**，有退出码回归的 **18 个**（第一批 3 + 第二批 4 +
  `check-imperative-construction` + 第四批 9）；其余 **33 个**仍是「顶层执行」结构，判据写错依旧可能
  静默全绿。第四批之后剩下的大头是**活体验收类**（`check-editor-host*` / `check-bridge-*` /
  `check-editor-boot` / `check-runtime-artifact` 等）：它们跑真宿主、真产物，「改坏即红」只能靠临时
  改坏生产代码，需要另定做法（目前只有 `gates:host` 在 CI 上跑真实行为）。


#### 扫描量自证的**读数基准**（2026-10-05 补：三次同类的教训）

「扫描量自证」（"我扫到了 N 个，集合非空"）本身也会骗人 —— 如果 **N 的阈值**是按**本地**读数定的，
而本地有**不入库的目录**（`tmp/` / `.verify/` / `coverage/` ……），阈值就会偏高，于是**本地绿、CI 红**。

近三批实际踩到过三次，形态各异、根因同类：

| # | 形态 | 表现 |
|---|---|---|
| 1 | 只处理 npm script body 的**第一段**（`prelint:ci` 的 body 是一整串 `&&`） | 误报 **24 个「不可达」** |
| 2 | 文档集合**写死 5 份** | 误报 **1 个「孤儿」**（那个脚本其实写在 `SERIALIZATION_MIGRATION.md` 里） |
| 3 | 阈值按**含 `tmp/`** 的读数定（本地 206 份 `.md` / CI 58 份） | **本地绿、CI 红**，把 master 红了两次 |

**规则**（写这条判据时照做）：

1. 凡"扫仓内某类文件"的判据，**排除清单里要有 `tmp/`** —— 本仓用它放临时评论 / PR body，**不入库**；
   与 `node_modules` / `dist` / `.git` / `coverage` / `.verify` / `.temp` 并列。
2. **阈值按干净检出的读数定**（宁低勿高），并在输出的 detail 里写明基准
   （例如 `58 份 .md（仓库内，不含 tmp/）`）—— 这样下一次读日志的人能立刻看出按什么定的。
3. **否定性结论**（"某某没人跑 / 没被提到"）**尤其要自证「扫全了」** ——
   它错的时候**看起来最像真的**（会给出具体名单，让人直接去改一份本来正确的文档）。
4. 写完先问一句：**这条判据在 CI 的干净检出上，读数会和我本地一样吗？**
   不一样就说明基准选错了 —— 前两次是人工核对发现的，第三次是 **CI** 发现的，代价是 master 红了两次。

#### 文档与门禁可信度的**清查清单**（2026-10-05 沉淀，9 个 PR 的结论）

这套清查的动机是一句话：**门禁的价值完全取决于"它真的在跑、而且说的是真话"**。
下面按"类别 → 症状 → 判据形状"列出已经钉住的东西，以及**还没钉但值得周期性复查**的。

| 类别 | 症状 | 判据形状（现状） |
|---|---|---|
| **脚本引用** | 文档提到一个不存在的脚本，读者以为"这条有人守着" | 已并入 `check-verifier-wiring` 判据 2（引用的 `.mjs` 必须存在） |
| **行号引用**（`ci.yml:NN`） | 上面插一行、下面全部漂一格，点进去是**另一条命令** | `check-doc-workflow-refs`：**只判越界 / 空行**，**不判"指到注释"**（有的引用有意指注释） |
| **步骤表 ↔ 实际**（§2.1 的 22 步） | 说"这条在 CI 里跑"，其实它只在本地 | 同脚本：每条命令必须出现在 `ci.yml` **或** `prelint:ci` 链路里 |
| **可达性**（不只是"被引用"） | 引用它的那个聚合脚本**本身是孤儿** | 同脚本判据 5：从每个 workflow 的 `run:` 出发做**传递闭包** |
| **文档说明**（手动脚本要有用法） | 写了却谁也不跑、也没人说它是干什么的 | 同脚本判据 6：每个 `scripts/*.mjs` **要么可达、要么文档里说得清** |
| **数量断言**（"N 个包 / N 条 / N 秒"） | 数字过时（包数、测试数、条数、耗时） | 同脚本判据 7 + 条数断言：**只钉"现状断言"**（历史读数与语境计数**不钉**），且**扫全部匹配**（`matchAll` 而非 `match`）；**包数量**这一类单独由 `check-package-counts.mjs` 守（issue #593）：登记「哪句话是哪个口径」并对照 `packages/` 实测，未登记的「N 个包」与不可换算位置写死即失败，口径与扩容方式见该脚本文件头 |
| **回归保护**（判据自己的测试） | "门禁自身的可靠性"反而没人守 | 同脚本判据 7：钉住 `r2ModuleScope.spec.ts` 的条数、两个脚本的自检条数、provider 回归文件的存在性 |

**还没钉、但值得周期性复查的**（写在这里，供下一次清查接手）：

- `docs/ARCHITECTURE_V2.md` §3.1 现状表里那些"缺口 / 存量"的描述是否仍与实测一致；
- 各 `MIGRATE_*.md` 的"进度"段（它们记的是阶段性结论，最容易停在半路）；
- `AGENTS.md` 里按包写的"存量"数字（如 R2 的基线组合数、R3 的存量处数）。

#### 三条通用原则（从四连同族问题里提炼）

这一段连续踩了四次同族问题，**共同点都是"一个判断没有落到「扫全 + 实测」上"**：
① 只处理 npm script body 的第一段 → 误报 24 个「不可达」；② 文档集合写死 5 份 → 误报 1 个「孤儿」；
③ 把"21 个包"判成对的（数字没核）；④ `match` 只回第一处 → 漏掉文档里的第二处条数断言。
前两次靠人工核对拦住，第三次靠 CI 拦住（代价是 master 红了两次），第四次靠"自己刚改过的数字自相矛盾"拦住。

1. **凡"扫仓内某类文件"的判据，排除清单里要有 `tmp/`**（本地放临时评论 / PR body 的目录，不入库）——
   它与 `node_modules` / `dist` / `.git` / `coverage` / `.verify` / `.temp` 并列。本地读数被抬高，
   就会出现"本地绿、CI 红"。
2. **凡怀疑"某某没人跑 / 某某没被提到 / 某某是对的"，先自证「扫全了」** ——
   这类判断错的时候**看起来最像真的**（会给出具体名单，让人直接去改一份本来正确的文档）。
   **"它不是错的"也是一个结论，同样需要证据。**
3. **凡阈值，按干净检出的读数定**（宁低勿高），并在输出 detail 里写明基准
   （例如 `58 份 .md（仓库内，不含 tmp/）`），让下一次读日志的人立刻看出按什么定的。

### 2.1.3 重复实现 / 孤儿副本门禁（issue #596）

**背景**：仓库根目录 `src/` 是搬家遗留的孤儿副本。`d160dd221` 把 `src/*` 移到 `packages/feng3d/src` 后，
`f4f28533e` 合并 GitHub master 时按「保留两侧」解决冲突，把整套旧 `src/`（426 files / 63253 insertions）
又带了回来；它不在 `workspaces` 里，不被 lint / 类型检查 / 构建 / 测试覆盖，全仓也没有引用，却安静存在了两个月。
一次性删除与迁移核对记录见 issue #595，本门禁负责**防复发**：同一个 feature 不允许保留第二份副本。

**判据**（`scripts/check-duplicate-implementations.mjs`）：

| # | 判据 | 判定 |
|---|---|---|
| 1 | 根目录不得再出现 `src/` | `<仓库根>/src` 存在即失败（**空目录也失败**，不必等文件入库）；报错附 issue #596 背景与删除方法 |
| 2 | 一级目录必须是「已知合法目录」或 package 源码 | 仓库根一级目录若含源码文件却不在 `ALLOWED_ROOT_DIRS` 里，报「孤儿源码目录」——典型是 `old-src/` / `legacy/` 这类搬家遗留副本 |
| 3 | 同名 feature 文件不得同时存在于非包目录与 `packages/*/src` | 比较**父目录名 + 文件名**（如 `math/Vector3D.ts`）与仓库根文件名；命中即失败。`index.*` 这类 barrel 与 `*.d.ts` 声明文件不参与比较（几乎每个包都有 `src/index.ts`，同名是结构常态） |
| 4 | `packages/*/src` 内不得成片出现内容完全相同的实现 | 对 `.ts/.tsx/.mts/.cts`（≥300 字节，排除 `*.spec.ts` / `*.test.ts` / `*.d.ts` / `index.*`）算 sha256；≤3 组只警告，>3 组或加 `--strict-identical` 才失败（**谨慎，避免误红**） |

判据 2 与 3 的分工：判据 2 管「目录整体就是孤儿」，判据 3 管「目录本身合法、但里面藏了一份与包内同名同路径的实现」
（例如有人把旧 `src/math/Vector3D.ts` 塞进 `e2e/` 或 `scripts/`）。判据 4 兜「文件名不同、内容逐字相同」的复制粘贴。

**白名单与扩容**（都在脚本顶部的常量里，改一处即可）：

- **合法一级目录** `ALLOWED_ROOT_DIRS`：新增仓库级目录（如 `benchmarks/`）时登记，值必须写中文理由。
  判据 2 只按目录名判断、不猜测内容；`tmp/` / `coverage/` / `.verify/` 等不入库或产物目录已在清单里，
  因此**本地临时目录里的副本不算违规**（这是有意的，CI 上也看不到它们）。
- **允许的同名 / 同内容重复** `DUPLICATE_PATH_ALLOWLIST`：条目形如
  `{ prefix: 'docs/archive/', reason: '……' }`；`prefix` 以 `/` 结尾按目录前缀匹配，否则按精确文件路径匹配。
  现有条目是 `docs/archive/`——历史 GLSL 参考样本**有意**按原相对路径归档（AGENTS.md §9），
  与 `packages/feng3d/src` 同名不是第二份实现。
- **同内容重复阈值** `IDENTICAL_WARN_LIMIT`（默认 3 组）：超过才失败；`--strict-identical` 可收紧到 1 组即失败。
- 白名单条目**必须写理由**（自检会断言），且只影响判据 3 / 4；**根目录 `src/` 没有任何豁免**。

**改坏即红（自证方式）**：

- 脚本**每次启动先跑 10 条内置合成样例自检**（`runSelfCheck`），覆盖「正常树 / 根 `src/` / 同名重复 /
  白名单 / 孤儿目录 / barrel 误报 / 同内容警告 / 同内容超限 / 扫描量自证 / 清单条目自身有效」。
  任一条不符合预期即 `exit 1`，**不会带着坏掉的判据去扫仓库**；`--self-test` 只跑这一组（不依赖仓库内容）。
- 退出码回归：`scripts/test/duplicateImplementations.spec.ts`（11 条，临时仓库 + 真实子进程），
  证明「判据命中 → 真的退出非 0」而不是「只打印一行字」。
- 手工验证红 / 绿（在真实仓库里即可，验完删除临时目录）：

  ```bash
  node scripts/check-duplicate-implementations.mjs                 # 正常树 → 0
  mkdir src && node scripts/check-duplicate-implementations.mjs; rm -rf src   # 根 src/ 回来 → 1（issue #596）
  node scripts/check-duplicate-implementations.mjs --self-test    # 只验判据本身 → 0
  ```

  Windows PowerShell 用 `New-Item -ItemType Directory src` / `Remove-Item -Recurse -Force src`。
- 用 `git archive` / 临时检出验证：`node <仓库>/scripts/check-duplicate-implementations.mjs --root <临时目录>`。
  `--root` 会拒绝没有 `package.json` 的目录，避免扫错地方却给出绿色结论。

**已知边界**（如实写下，不假装是语义级重复检测）：

- 判据 3 只认「父目录名 + 文件名」相同。同一实现改成不同文件名 / 不同父目录名不会被认出——
  它守的是 issue #596 那种「整目录搬回来」的常见形态，不是编译器级 clone detection；判据 4 兜内容相同的部分。
- 判据 3 对「同名但内容不同」也报：同名本身就会误导检索与重构（正是 issue #596 的问题），
  不是只有逐字相同才算重复实现。
- 判据只按路径与内容判断，**不判断两份实现是否语义等价**；判据 4 的阈值是为了避免「少量同内容样板」
  把门禁变成天天误红，超阈值时仍需人工确认后合并实现或登记白名单。

**接线位置**：`package.json` 的 `prelint:ci` 末尾加
`node scripts/check-duplicate-implementations.mjs`；`ci.yml` **不需要新增步骤**——quality job 第 1 步
`npm run lint:ci` 会先触发 `prelint:ci`，所以它随 CI 一起跑，本地 `npm run ci` 也覆盖它。

### 2.2 编辑器 job

`packages/editor` 在根 eslint 配置里被整体忽略（它有自己的 `eslint.config.js`）且根配置的 `ignores` 无法用命令行绕过，因此单独一步：

| 步骤 | 命令 | 是否门禁 |
|---|---|---|
| 编辑器 lint | `npm run lint --workspace feng3d-editor` | 是 |
| 字段描述表是否为最新（#147） | `node scripts/gen-objectview-schema.mjs --check` | 是 |
| 模块级注册副作用（R2，#170） | `node scripts/check-editor-module-effects.mjs` | 是 |
| AI 桥接一致性（#168） | `node scripts/editor-mcp-check.mjs` | 是 |
| 宿主形态门禁（#272 / #273 / #274 / #276 / #277 / #278 / #280，共 **22 条**） | `npm run gates:host`（挂在 `prelint:ci` 钩子上，随 `npm run lint:ci` 进 CI）：`check-editor-host` / `check-bridge-relay` / `check-bridge-socket` / `check-bridge-security`（**D9 通信安全**：跨源 `Origin` / `Origin: null` / 非本机 `Host`（DNS rebinding）/ 端口不符的**负例**，外加**一次性 token** 的三条——缺 / 错被拒、带的能过，且验了"调用方端点不要求 token"这个**范围**；HTTP 与 WebSocket 握手共用 `bridge/security.mjs` 的同一份判据，另有 12 条纯函数单测）/ `check-editor-workspace` / `check-editor-host-config` / `check-editor-host-options` / `check-editor-host-methods` / `check-editor-host-batch` / `check-editor-boot` / `check-editor-plugin-tree` / `check-editor-project-build` / `check-editor-project-publish` / `check-editor-publish-files` / `check-runtime-half-deps`（含 #276 第三端边界，自带 8 条合成样例自检）/ `check-runtime-artifact` / `check-editor-no-project-script`（**#271 收尾**：编辑器不得再依赖"项目脚本（`project.js`）"那条旧链路——它要由"编辑器内浏览器 TypeScript services"编译，而**编译器本体从未加载**、D12 已取消编辑器内编译，失败还只 `console.warn`；判据 2 条 + **4 条判据自证**，只扫源码）/ `check-editor-project-shape`（**#274 P3**：新建的项目骨架必须是**标准 npm 工程**（D12）——模板里同时有 `package.json` 与 `feng3d.project.json`（决策 16：不合并）、`package.json` 里有 `scripts.build`（决策 13：构建命令由项目自己给），**并且** `EditorRS.ts` 的 `templateurls` 真的列了它们（"文件有了、清单没列"是最容易漏的一向），**反向**再验 `templateurls` 里每一项源文件都真实存在（列了却没文件 → `loader.loadText` reject → 新建 / 升级项目整条失败，#619：模板删了 `libs/`、清单还列着 6 条），外加模板 `index.html` 必须有 `app.js` 要的 `<canvas id="webgpu">`；判据 9 条 + **12 条判据自证**，只扫文件与源码；第 4 条守模板 `tsconfig.json` 走 `include` 通配——判据**容忍 JSONC**（砍注释 + 去尾随逗号），否则会因"合法的 tsconfig 写法"误报）/ `check-editor-dead-code`（**#280**：**已删除的模块不许复活**——本仓删东西时习惯在文档里写"不复活这段"，但在那之前它**只有纪律没有执行者**。判据 2 条（路径确实不存在 + 没人 import/re-export 它，注释与普通字符串不算）+ **4 条判据自证** + 空转检查（清单为空即失败），只扫源码）/ `check-verifier-wiring`（**元规则「每条规范必须有执行者」的执行者**：`scripts/check-*.mjs` 必须被某个 workflow 或 `package.json` 的 script 引用 —— 写了门禁却没人跑就是**空转**；反向判据「被引用的脚本必须存在」防接线指向空气；三条**空转自证** + 一条**自指判据**（它自己也得在被引用之列）。实测 41 个检查器 / 58 条引用）/ `editor-singleton-survey`（#278 的单例台账：引用面读数、**顶层 `new` 基线**、迁完的不许复活、**`editorRS` 不许在模块顶层被使用**——阶段 4a 把装配改成显式调用后，这一条从"启发式指路"升成了判据；**在册单例的消费面只减不增**（`MAX_REFERENCES`：`editorAsset` 1——它只剩装配点的注入键名；`editorRS` / `menuConfig` 均已迁完并移入 `MIGRATED`）——引用处数**排除注释**：注释里提到某个名字是说明，不是"谁在用它"）——前 16 条各自起真宿主进程或真打包，用临时项目目录，**不开浏览器**；最后三条只扫文件与源码 | 是 |
| 编辑器类型检查（editor 自身，#133） | `node scripts/check-editor-types.mjs`（内部跑 vue-tsc，按路径分类） | 是 |

**宿主形态门禁为什么挂在 `prelint:ci` 而不是 `ci.yml` 的独立步骤**：这 22 条是「编辑器宿主形态」那一系列
（cordis 宿主进程 / 桥接通道 / 宿主服务 / 项目构建发布 / 插件三端 / 单例迁移台账）的验收脚本，前 15 条**离线可跑**
（各自起真宿主进程或真打包，用临时项目目录，不开浏览器）。按根 [AGENTS.md](../AGENTS.md) §15 的元规则
「没有执行者的不算规范」，它们此前**只在本机跑过**——脚本在、门禁不在，等于没有。

进 CI 走的是与 `check-math-no-class.mjs` **同一条路**（见 §2.1 末尾）：改 `.github/workflows/**`
需要 `workflow` scope 的凭据，而本仓推送凭据只有 `repo` / `gist` / `read:org`，GitHub 会直接拒收
（实测 `refusing to allow an OAuth App to create or update workflow ... without workflow scope`）。
所以挂到 `prelint:ci` 钩子（质量门禁 job 第一步就是 `npm run lint:ci`），并在根 `package.json`
留一条 **`npm run gates:host`** 便于本地单跑 / 单独定位。

两点要知道：

- **只在 CI 路径上跑**：`prelint`（本地 `npm run lint` 用的那个钩子）**没有被改**，所以日常 lint
  不会多花这十几秒；`npm run lint:ci` 与 `npm run ci` 会跑。
- **失败即停**：`gates:host` 里 22 条用 `&&` 串起来，**第一条失败、后面的就不再执行**——
  红了先看是哪一条、修完再推，别把"后面没报错"当成"后面没问题"。

本地实测（Windows + 完整 `node_modules`）：**22 条全绿，总耗时约 32 秒**
（最后四条 `check-editor-project-shape` / `check-editor-dead-code` /
`check-verifier-wiring` / `check-doc-workflow-refs` 只扫文件与源码，合计不到 1 秒）
（最慢的 `check-editor-project-build.mjs` 约 6 秒），对 job 的 40 分钟超时无压力。
> 接线时按 ubuntu 语义复核这批脚本，抓到一处**"只在本机 Windows 成立"**的断言并顺带修掉：
> `bin/host/projectWorkspace.mjs` 原用 `node:path` 的 `isAbsolute` 判绝对路径，而它在 posix 下
> 不认 `C:\Windows\win.ini` / `\\server\share`（见 `check-editor-workspace.mjs` 的「拒绝绝对路径（Windows 形式）」）。
> 这正是"门禁不进 CI 就没人知道"的实例。

**最后一条也已接线**：`scripts/editor-slots.mjs --open`（#276 S2b 的界面判据）跑在 **dev server** 上，
只能加进 `editor-e2e` job——那要改 `.github/workflows/**`，需要带 `workflow` scope 的凭据。凭据到位后
已接上（见 §2.3 表格里那一行，`.github/workflows/ci.yml` 的 `editor-e2e` job）。至此 **#276 三条验收的
守门脚本全部有 CI 执行者**：验收①（宿主装卸不残留）走 `check-editor-plugin-tree`，验收③（两端 `__type__`
都有行为）走 `check-runtime-artifact`，验收②的界面那一段走本步。

**模块级注册副作用为什么按 AST 而不是正则**：判据是「**模块顶层**有没有注册调用」——
函数/类/对象内部调用 `registerXxx` 是正常的（那是运行时逻辑）。正则要判断"这行在不在函数里"
就得自己做大括号配对，做不到；TypeScript 的 AST 一行就能问清。唯一允许的安装点是应用入口
`vue-app/main.ts`（它就是干这个的），白名单会**反向校验**：登记的文件必须存在且确实还有注册调用，
否则报"过期登记"——免得白名单变成"把报错文件名贴进来"的后门。

**这条门禁要拦的是什么**：`registerLogic` 写在文件末尾是最自然的写法，代价是"编辑器有哪些 Logic"
取决于 import 图的执行顺序——漏 import 一个文件，那个类型就静默失去行为（`logic()` 返回 `null`）。
issue #170 把 23 处 `registerLogic` 与 21 条属性面板配置搬进插件清单后，`src/**` 里除入口外已为 0 处。
（同一份脚本还会**只报告不拦**地列出模块级可变缓存容器——那是 R2 的另一半，见 #170 的范围说明。）

**AI 桥接一致性为什么必须单独一步**：桥接一边是 `scripts/editor-mcp-server.mjs` 里的 MCP 工具定义、
一边是 `src/bridge/` 里的方法总表，两边靠人手对齐。漏一个的后果是**静默的**——
AI 以为有这个工具、调用却 404，而所有单元测试都还是绿的。这一步离线可跑（不需要页面），
把工具定义、接线表、桥接源码里的方法名、以及 `docs/EDITOR_AI_BRIDGE.md` 的方法表四者互相钉住。

**`lint:ci` 依赖先构建 `eslint-plugin-feng3d`**：根 `eslint.config.js` 里
`import feng3dPlugin from 'eslint-plugin-feng3d'` 解析到该包的 `dist/index.js`，
而 `dist/` 在 `.gitignore` 中、干净检出后并不存在。因此 `lint:ci` 配了 `prelint:ci`
前置脚本先执行 `npm run build --workspace eslint-plugin-feng3d`。漏掉这一步时，
CI 会以 `ERR_MODULE_NOT_FOUND: Cannot find module .../node_modules/eslint-plugin-feng3d/dist/index.js`
失败——本地因为早已构建过 `dist/` 而看不出来，只有干净检出才暴露。

**编辑器类型检查怎么做成门禁的**（issue #133）：editor 通过 workspace 链接 import 的是
`feng3d` / `polyfill` 的**源码**（不是 `.d.ts`），vue-tsc 会顺着 import 深检这些库的
源码，报出的是它们既有的类型错误，例如：

- `packages/feng3d/src/core/View.ts` —— canvas 断言与 `HTMLCanvasElement` 不匹配
- `packages/feng3d/src/materials/StandardMaterial.ts`、`TextureMaterial.ts` ——
  `TextureField` / `Texture | TextureResource` 收窄
- `packages/polyfill/src/ClassUtils.ts` —— 未使用的 `@ts-expect-error`

这些在库自己的 `tsc` 下不出现（其 tsconfig 关闭了 `strictNullChecks` 等 4 项），
也不是 editor 自身的问题。所以这一步**不看退出码**，而是跑
`node scripts/check-editor-types.mjs`：它按路径分类——`packages/editor/**` 的错误必须为 0
（不通过则门禁变红），主仓源码的错误单列并打印前几条摘要，既不属于 editor 也不属于已知主仓
路径的错误同样判失败（避免新增来源被悄悄算成噪音）。
于是"editor 自己的类型是否干净"成了可靠指标，而库源码的类型收敛仍是独立事项（见 §6）。

### 2.3 编辑器浏览器 e2e job

`npm run test:e2e:editor`（配置：`packages/editor/playwright.config.ts`）。它**测构建产物**而不是 dev server：起包内静态服务器（等价于用户 `npx feng3d-editor`），因为「产物加载失败 → 白屏」这类缺陷在 dev 下会被 vite 的裸导入解析掩盖。

**为什么断言只覆盖「加载层错误」**：CI 是 ubuntu headless、**没有可用 GPU**，实测会连锁报出
`WebGPU device was lost: Device was destroyed.` → `提交渲染失败：RangeError ... createBuffer`
→ `Maximum call stack size exceeded`。这些在本地（有 GPU）不会出现。

**issue #154 已把这条链拆开并给出结论**（不依赖 GPU 也能复现）：

| 现象 | 性质 | 处理 |
|---|---|---|
| `Device lost ("destroyed")` / `Uncaptured error` 变成 `[pageerror]` | 错误处理路径的真实缺陷：`quitIfWebGPUNotAvailable` 给 `device.lost` / `device.onuncapturederror` 挂了**会抛异常**的回调，丢失后每个未捕获错误都变成一个 uncaught 异常 | 删掉这两处重复监听（设备级监听统一由 `WebGPU.installDeviceListeners` 负责），初始化失败路径保留 |
| `createBuffer` 的误导性 `RangeError` | 设备已失效后的**次生**现象（64 字节不可能"太大"），不是尺寸计算错误 | 设备丢失后 `WebGPU.submit` 直接跳过，重建完成前不再编码 |
| `Maximum call stack size exceeded` | **独立缺陷**：`ComputedReactivity.run()` 求值抛异常时不恢复 `Reactivity.activeReactivity`，下一帧再读同一 computed 会把它登记成自己的父节点，之后一次属性变更在 `trigger()` 里自我递归 | 在 `run()` / `isChildrenChanged()` / `forceTrack()` / `noTrack()` / `batchRun()` 的异常路径补 `finally` 恢复 |
| `getCompilationInfo` 报 "Instance dropped" | 设备丢失时该 Promise 会 reject，原代码没 `.catch`，变成 unhandled rejection | 补 `.catch` 如实记录 |

因此「设备丢失 → 错误风暴」这条路径已**降级为最多各记一条日志**：设备丢失后 `WebGPU` 自动重建（30s 窗口内最多 3 次，防重建风暴），重建期间 `EditorView` 跳过提交并只提示一次。

即便如此，用例**仍只匹配模块解析失败 / 资源 404 / 脚本执行异常**这类**加载层**错误：无 GPU 的 runner 拿不到 adapter 属于环境差异，把它设成门禁会让用例在 CI 上恒红，反而掩盖真正的产物缺陷。设备丢失的回归由**不依赖 GPU 的单元测试**承担：
`packages/reactivity/test/computedExceptionSafety.spec.ts`（栈溢出根因）、
`packages/webgpu/test/WebGPUDeviceLost.spec.ts`（重建 / 重建期不提交 / 提交失败只报一次）、
`packages/webgpu/test/quitIfWebGPUNotAvailable.spec.ts`（不再挂会抛错的监听）。

**有 GPU 环境下的对照结论**（补记，供将来有人拿到 GPU runner 时参考）：

本机是一台有 NVIDIA GPU 的机器，而 **headless 的 Chromium 拿不到 WebGPU adapter**
（`requestAdapter returned null`）——要跑像素判据必须切成**有头**（自检脚本支持
`EDITOR_HEADLESS=0`）。同一批自检在两种环境下的结果对比：

| 自检 | 无 GPU（headless，CI 条件） | 有 GPU（有头，本机） |
|---|---|---|
| `editor-bridge-smoke.mjs`（89 项） | 76 通过 / 13 失败 | **89 通过 / 0 失败** |
| `editor-bridge-fuzz.mjs` | 接受 17 / 拒绝 73 | 接受 23 / 拒绝 67（多接受的是依赖画面的用例） |
| `editor-e2e-scene.mjs` | 像素判据**跳过** | **10/10**，判据三「画面有内容」真跑并通过 |
| `editor-bridge-stress.mjs` | `view.probe` / `view.screenshot` 跳过 | 全部真跑，耗时均在阈值内 |
| `editor-scene-view-cycle.mjs` | 3/3 | **修复前 2/3**（见下） |

两条重要结论：

1. **此前记为"13 条已知失败"的项，全部是无 GPU 环境限制**——有头下 89/89 全过，不是既有缺陷；
2. **有 GPU 才暴露出一层真实问题**：反复卸载/重建场景视图时刷出 **90 条 WebGPU 未捕获错误**
   （`texture size [width:0,height:0] is empty` → `CreateView` / `BeginRenderPass` / `Submit` 连锁失败），
   根因是 `ViewLogic.#update()` 在布局尺寸为 0 时把 `canvas.width/height` 写成了 0，
   而 WebGPU 的画布纹理尺寸就是它。已由 #205 修掉（90 → 0）。
   也就是说：**"无 GPU 环境看不到这一层"不等于"这一层不存在"**，有 GPU 的自检值得定期跑一次。

有效性靠**破坏性验证**保证（门禁最怕「永远绿」）：把产物入口 JS 指向不存在的文件后，用例立刻变红。注意这里有个反直觉点——**移除 importmap 不会让用例变红**，因为 feng3d 已内置进产物（#145 的修复），产物不再有该裸导入；所以验证「用例有效性」要用真正切断加载的方式。

`test:e2e:editor` 之后还有若干步，都对着 **CI 起的编辑器宿主**（`node packages/editor/bin/serve.mjs --new`，
它自带 `/__editor-bridge/*`，不需要 vite dev server）跑，因此先轮询 `http://127.0.0.1:3000/__editor-bridge/ping`
确认就绪（固定 sleep 在 CI 上不可靠）：

| 步骤 | 命令 | 判据 |
|---|---|---|
| AI 桥接端到端验收（#150） | `node scripts/editor-e2e-scene.mjs --open` | 从零搭场景 + 导出→导入**往返等价**（结构自洽、画面有内容；无 GPU 时像素判据跳过，`EDITOR_HEADLESS=0` 有头时真跑——本机实测 10/10） |
| 粒子示例端到端（R8 行为层） | `npx playwright test e2e/particlesystem.spec.ts` | 9 个粒子示例逐个校验「运行期无错误」（页面抛错 / WebGPU 校验失败 / 着色器编译失败都会落日志），有可用设备时再加「渲染循环在提交帧」；**不比对像素**，因此不受 runner 显卡差异影响。CI 的软件 WebGPU（SwiftShader）会在几秒后以 `destroyed` 回收设备——该用例监听 `device.lost` 并在此情况下跳过提交计数（issue #154：引擎此时停止向已失效设备提交），本机真实 GPU 上仍真跑 |
| 插件贡献表自洽（#168） | `node scripts/editor-plugins.mjs --open --check` | 真浏览器里取到的贡献表：贡献点都有来源、来源都在插件列表里、id 唯一、落位已知 |
| 插槽驱动的界面（#276 S2b） | `node scripts/editor-slots.mjs --open` | 关掉一个面板插件后**界面标签真的少一个**、恢复后回来；面板标签数与贡献表面板数一致；pageerror 0（本机实测 11/11） |
| 选中同步（#173） | `node scripts/editor-selection-sync-check.mjs --open` | 关闭再打开面板后，检查器/层级树**自己恢复**到当前选中（一次性事件 + 异步组件的经典坑） |
| 场景视图反复卸载/重建（#177） | `node scripts/editor-scene-view-cycle.mjs --open` | 反复关/开「场景」面板三轮，不出现引擎侧爆栈与 `reading 'elements'` |
| 宿主装载插件端到端（#276 验收② + 任务 4） | `node scripts/editor-plugin-host-load.mjs` | 真构建产物 + esbuild 打的真插件包 → 宿主注入 `window.__EDITOR_BOOT__` → 界面出现该插件贡献的面板、内置面板一个不少、零 pageerror（本机实测 6/6） |
| 插件自带 AI 工具端到端（#281 路径 A） | `node scripts/editor-mcp-plugin-tools.mjs` | 起真页面 → 宿主装载插件包 → 经真 MCP server 取 `tools/list`：静态基线照常在、多出 `rotate_info`、`tools/call` 调得通、经桥接禁用后立刻消失 |
| 运行形态（#271 P0 第三条链路） | `node scripts/editor-run-preview.mjs --url http://localhost:3000` | 纯数据场景读得出来（`objects > 0`）、渲染循环**真的在提交帧**（`frames > 10`）、**不再请求废掉的 `project.js`**；无 GPU 时按"环境限制"记，但要求 WebGPU 失败**被如实报出**（不许静默成功） |
| 页面侧 WebSocket 通道（#273 第三阶段） | `node scripts/editor-bridge-ws-page.mjs --url http://localhost:3000` | `/ping` 里能看到 `transport: websocket`（判据在**服务端记录**上，页面自己说连上不算）、HTTP 发起的调用由 WS 页面执行并回传（跨通道证明同一份命令层）、退路 `?bridgeSocket=0` 照旧可用 |
| 页面直接调宿主方法（#272 的"宿主面板"地基） | `node scripts/editor-page-host-call.mjs` | 页面里能调 `host.workspace.info` / `list`（拿到的是**项目内相对路径**）、宿主方法抛的错在页面里也如实、界面上真的多了「宿主」面板且显示的是宿主打开的项目 |

这些脚本的 `--open` 都是自己用 Playwright 开页面（桥接是**页面轮询**模型，
没有页面在轮询时所有调用都只会超时）。开页逻辑共用 `scripts/editor-bridge-page.mjs`。

**后五步为什么现在才进来**：它们此前和那 15 条离线门禁一样"只在本机跑过"——把整段写成
`ci.yml` 的步骤需要 `workflow` scope 的凭据（原因见 §2.2）。凭据到位后一次接上。
其中 `editor-page-host-call.mjs` 与 `editor-plugin-host-load.mjs` 需要**构建产物**，而本 job
第 5 步 `npm run test:e2e:editor` 已经产出 `packages/editor/public/`，所以不必再加 `--build`。

**判据的语言依赖要当心**：这几步刻意**不依赖界面文案**（用标签数量、或 `panels.host` 这种
两种语言下都一样的 key），因此换 runner 也稳；唯一断言中文文案的是 `editor-slots.mjs`，
它把页面 locale 钉成 `zh-CN`（原因见 §2.2 末尾那段的实测记录）。

**贡献表这一步不是纯逻辑测试的重复**：`packages/editor/test/pluginTable.spec.ts` 验的是表的
**语义**（离线、纯函数），而表是通过 `editor.plugins` 从**跑着的编辑器**里取出来的——
注册表接线断了、面板没进布局、来源插件丢了，纯函数测试一个都发现不了。

**插槽那一步同理，且更靠后一段**：#276 之后界面的数据来源是
「清单 → 投影 → 插槽 → 界面」。单元测试覆盖前两段（`test/slotProjection.spec.ts` /
`slotInstall.spec.ts`），**最后一段（`slots/changed` → 界面重算）只有真页面能验**
——注册表接错、界面还在读旧查询、订阅没建立，纯函数测试一个都发现不了。

### 2.4 虚拟几何工程化 job（M2 #1063 Phase A + Phase B）

`ci.yml` 末尾追加两个 job（追加在既有 job 之后，不改动既有步骤行号/表格步骤号；Phase B 起 `virtual-mesh-e2e` 通过 `needs: virtual-mesh-assets` 串行依赖并交接资产 artifact），覆盖的 issue 为
[#1063](https://github.com/feng3d-labs/feng3d/issues/1063)。完整验证矩阵、口径与限制见
[virtual-mesh-ci-matrix.md](./virtual-mesh-ci-matrix.md)；基准/阈值口径见 [virtual-mesh-benchmark-thresholds.md](./virtual-mesh-benchmark-thresholds.md)。

| job | 触发/依赖 | 步骤与命令 | 判据/产物 |
|---|---|---|---|
| `virtual-mesh-assets` | 每次 CI（PR / master / dispatch）；**零 npm 依赖**（ubuntu-latest 自带 g++ + Node 22） | ① `actions/cache@v4` 缓存 `.ci-cache/vgm-builder`（key 绑定 `hashFiles('tools/vgm-builder/**')`；`.ci-cache/` 已入 `.gitignore` 以保持干净工作树）<br>② `node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline --builder .ci-cache/vgm-builder --res 32`<br>③ `node scripts/check-virtual-mesh-bench.mjs --check-baseline`（强制权威基线绑定）<br>④ 上传 `report.json` / `run.log` / manifest / stats / `.vgm` / `.vgc` / `world/`（`if: always()`，保留 14 天，供 e2e job 交接） | 编译/复用 `vgm-builder` → `small --res 32` 双次构建逐字节一致 → `verify-vgm` / `verify-vgm-invariants` → `pack-vgc1`（第二次打包比对 `.vgc` 确定性）→ `verify-vgc --decode --vgm` 逐页 bit-exact → 仓库内 `citadel_128.vgm` 全量打包（#1060 Phase B 默认 v1.1/VMR3）并断言 `.vgc` 字节 `1,254,817` / sha256 `9dcca53a…f2750`，另以 `--metadata-codec vmt3` 输出 v1.0 断言字节 `1,265,377` / sha256 `1841d6c9…dd9a8b`（Phase A 兼容）→ `verify-vgc --decode` → **Phase B：确定性 VWP1 世界包**（`make-world-demo.mjs --verify`，断言 `world_demo.vwp1` 92,480 B / sha256 `57607832…d18e9`、7 文件齐全、`verify-vwp1` 全量解码 OK）；`report.meta` 记录 `gitHead`/`workingTreeDirtyAtRun`，报告/日志路径经 `sanitizeText` 脱敏；本地 WSL g++ 13.3 Phase A 实测冷编译 11.26 s、缓存命中 1.31 s；CI Phase A 实测首次冷缓存 job 墙钟 23 s（其中编译 7.54 s / pipeline 8.39 s）、缓存命中 job 墙钟 13–15 s；Phase B 新 head CI 实测见下方 bullets |
| `virtual-mesh-e2e` | 每次 CI；**`needs: virtual-mesh-assets`**（同 run artifact 交接）；需要 `npm ci` + Playwright（与 `editor-e2e` 同样需 `npx playwright install --with-deps chromium`，root `playwright.config.ts` 用系统 Chrome） | ① 下载 `vm-asset-pipeline-<run_id>-attempt<n>` 到 `tmp/vm-asset-artifact`<br>② `node scripts/verify-virtual-mesh-asset-handoff.mjs --dir tmp/vm-asset-artifact --expect-head "${{ github.sha }}" --require-clean`（离线校验 report/全部 sha256/世界包解码/citadel vgc bit-exact/脱敏/干净 head）<br>③ `--prepare-e2e` 复制世界包与 VGC1 到 examples resources 临时路径<br>④ 后台起 `npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000 --strictPort` 并轮询 `/index.html` 就绪<br>⑤ `npm run test:e2e:virtual-mesh`（**8 场景**）<br>⑥ `VM_E2E_HANDOFF_ARTIFACT_DIR=tmp/vm-asset-artifact npx playwright test e2e/virtualMeshHandoff.spec.ts`（**2 用例**：浏览器加载 CI 构建世界包与 VGC1，校验 dev server 返回字节 sha256 与 report 一致）<br>⑦ `--cleanup` 清理临时产物（`if: always()`）<br>⑧ 上传失败诊断 `.verify/output/**/error-context.md` 与 dev server 日志（`if: always()`，保留 14 天） | runner 无 GPU：**实测其软件 WebGPU（SwiftShader）设备数秒后被回收、画布截图为黑、流式收敛等待卡在「提交帧」**（与 §2.3 无 GPU runner 记录一致）。因此 e2e 自动识别软件适配器后**只严格校验行为层**（8 场景的加载就绪/回退状态与 `#banner` 提示/资产 `citadel_128` 或 `world_demo.vwp1`、页面/Playwright 的 console·page·validation error 为 0，仅放行 device/gpu/instance dropped 环境噪声；软件适配器识别由共享 `scripts/virtual-mesh-software-adapter.mjs` 提供并去掉裸 `google`），软件渲染下亮像素仅记录 annotation、**不作亮像素阈值/截图断言**；像素基线、画布黑屏（亮像素阈值）与流式收敛/页 CRC/Range 断言在**真实 GPU** 上执行；**CI 托管 runner 的 SwiftShader 仅验证行为层；真实 GPU 像素基线由本地实测证据覆盖，自托管 GPU 像素门禁为 Phase C**；软件环境记录 annotation 不冒充像素/性能证据。轻量基准（`bench-virtual-mesh-m2.mjs` + `check-virtual-mesh-bench.mjs --measured`）同样在真实 GPU 上运行（同参考环境判定 22 项性能阈值；软件/跨环境 SKIP），CI 中由 `virtual-mesh-assets` 的 `--check-baseline` 与质量门禁的比较器单测守住基线与判据；基线/阈值/golden 由 `check-e2e-thresholds`（已扫描 `e2e/virtualMesh.config.ts`）与 `check-e2e-golden`（**205 个基线**）守护 |

- 新增/更新脚本（Phase A + Phase B）：`scripts/bench-virtual-mesh-m2.mjs`、`scripts/check-virtual-mesh-bench.mjs`、`scripts/vm-asset-pipeline.mjs`、`scripts/verify-virtual-mesh-asset-handoff.mjs`、`scripts/virtual-mesh-software-adapter.mjs`、`scripts/test/virtualMeshBenchThresholds.spec.ts`（10 条）、`scripts/test/virtualMeshBenchThresholdsEdge.spec.ts`（5 条，既有）、`scripts/test/virtualMeshSoftwareAdapter.spec.ts`（6 条）、`e2e/virtualMesh.config.ts`、`e2e/virtualMesh.spec.ts`、`e2e/virtualMeshHandoff.spec.ts`；npm scripts：`test:e2e:virtual-mesh`、`test:e2e:virtual-mesh:update`、`test:e2e:virtual-mesh:handoff`、`bench:virtual-mesh:m2`、`check:virtual-mesh-bench`、`verify:virtual-mesh-assets`、`verify:virtual-mesh-handoff`。
- 文档站构建校验（#1064 Phase B→Phase C）：`virtual-mesh-e2e` job 在 Playwright chromium 安装后执行 `node scripts/check-docs-site.mjs`（静态：产物/配置/docs 单一来源/站内链接/导航覆盖/示例链接格式）与 `node scripts/check-docs-site.mjs --browser`（本地 127.0.0.1 静态服务 headless：首页/18 关键页/搜索/深色主题/上一页下一页/0 console error；不访问外部示例链接、不部署、不发布）；`--online` 示例链接 200 核对使用；规则与结果见 [virtual-mesh-docs-site.md](./virtual-mesh-docs-site.md)。**Phase C（2026-12-22 授权）：已授权且 `pages.yml` 已接入 `/docs-site/`——PR 仅构建校验、不部署；合并 master 后由 Deploy pages 自动部署；Phase C 合并前 `/docs-site/` 仍 404；合并后现已上线 200（2026-12-22）；旧站、`/preview/`、`/dev/` 不替换；npm 不发布、不推 tag。**
- 本地/跨浏览器开关（只影响显式设置时，默认行为不变）：`PLAYWRIGHT_CHANNEL=msedge` 用 Edge 跑同一套 e2e；`VM_E2E_CHROME_ARGS="--use-webgpu-adapter=swiftshader|d3d12"` 追加 Chrome 启动参数（用于软件冒烟 / Windows D3D12 验证记录）；`PLAYWRIGHT_DEV_PORT` / `PLAYWRIGHT_BASE_URL` 可在本机并行工作树避让 3000 端口（默认仍 3000，CI 不设置）；`VM_E2E_HANDOFF_ARTIFACT_DIR` 设置时启用资产交接浏览器用例（否则 skip）。
- CI 实测（Phase A run 49948501462 / 49949505855 / 49952751691 / master 49985046875）：`virtual-mesh-assets` 首次冷缓存 job 墙钟 **23 s**（其中编译 7.54 s / pipeline 8.39 s，其余为 checkout/setup/上传）、缓存命中 job 墙钟 **13–15 s**；`virtual-mesh-e2e` **59–63 s**；新增 job 不显著拉长总墙钟（质量门禁 5m11s / 6m24s、编辑器 e2e 3m47s / 3m57s），连续多次 green run 无 flaky（首次 run 49947155979 失败为托管 runner SwiftShader 环境限制，已在 run 49948501462 前降级修复）；**软件渲染分支与配置头注释一致：仅严格校验行为层，亮像素仅记录 annotation，不作亮像素阈值/截图断言；像素基线与亮像素阈值仅在真实 GPU 上执行**。
- **CI 实测（Phase B；历史与最终 run 分列）**：
  - **历史 run [49992194765](https://github.com/feng3d-labs/feng3d/actions/runs/49992194765)（head `5a3507077`；5 job 全绿）**：`virtual-mesh-assets` **16 s**（16/16 PASS，缓存命中，pipeline 1.53 s，**artifact 18 文件 / 2,753,639 B** 含世界包，`meta.gitHead=866fc495…`）；`virtual-mesh-e2e` **2m27s**（离线校验 16/16、8 场景软件行为层 **8 passed / 28.4 s**、资产交接浏览器 **2 passed / 1.1 m**）；质量门禁 **6m39s**（全量 460 passed files + 3 skipped（463）/ 5054 passed + 4 skipped（5058）；覆盖率 68.35/**59.02（历史 run）**/62.51/69.37 通过阈值/虚高/地板/分表一致；文档链接 110 文件/1077 链接/坏链 0；doc-refs 2857 文件/238 引用；golden 205；R8 0/1；许可 99/0）；编辑器（lint+类型）43 s；编辑器（browser e2e）3m45s。
  - **审核前已审 head `adda5c001` 的最终 run [49994610386](https://github.com/feng3d-labs/feng3d/actions/runs/49994610386)（5 job 全绿）**：`virtual-mesh-assets` **30 s**（16/16，**artifact 18 文件 / 2,753,629 B**，`meta.gitHead=082eb82e…`（PR merge ref））；`virtual-mesh-e2e` **2m26s**（离线校验 16/16、8 场景 **8 passed / 30.4 s**、交接 **2 passed / 1.1 m**）；质量门禁 **5m04s**（全量 460/5054+4 skip；覆盖率 68.35/**59.03（15688/26573，最终 run）**/62.51/69.37；doc-refs 2857/238；文档链接 110/1077 坏链 0；golden 205；R8 0/1）；编辑器 49 s；编辑器 e2e 3m30s；PR preview / Deploy pages success（未打 preview label → 构建 skipped）。
  - **合并 #1093 后最终代码线（采样 commit `68854b9b4`，含 #1091 + #1093）与审核修复后新 head 的 run**：见 PR #1092 正文/CI checks（要求 5 job 全绿；权威基线 22 项/`--check-baseline`、golden 205、离线 16/16、handoff 2/2、链接 0 坏链、合并 #1093 后测试计数以该 run 为准；采样后仅基线/CSV/文档/证据提交，不改运行时）。详见 [virtual-mesh-ci-matrix.md](./virtual-mesh-ci-matrix.md) §3.3/§5 与 PR #1092 正文。

---

## 3. 发布流程（`.github/workflows/release.yml`）

### 3.1 怎么发

```bash
git tag v0.6.1
git push origin v0.6.1
```

推 tag 即发布。tag 同时充当**发布记录**和**目标版本来源**（也接受不带 `v` 的 `0.6.1` 形式）。

也可以用 Actions → Release → Run workflow 手动触发，可勾选「仅预演」与「保证每个子包都发出新版本（`--bump-all`，见 §3.2.1）」。无论推 tag 还是手动触发，**发布前都会用同一组版本参数先跑一遍预演**，确保预演出的版本分配就是实际要发的。

### 3.2 版本语义

本仓库历史上各包独立发版（`feng3d` 0.9.0、`@feng3d/reactivity` 1.0.13、`@feng3d/path` 0.0.8…），因此**不强制统一版本号**。默认策略是「只升不降」：

1. tag 版本是「本次目标版本」：包的当前版本低于目标版本才抬到目标版本；已高于目标版本的包保持原版本不动（不把 `@feng3d/reactivity` 从 1.0.13 降回 0.6.1）。
2. 抬版后逐个比对 npm registry：**版本已存在则跳过**。因此重复推同一个 tag 是幂等的，只有真正的新版本会发布。
3. 首次发布（registry 上查不到该包名）按目标版本发布，并在摘要里标出 `（首次发布）`。
4. **拒绝降级**：若选定版本低于该包在 npm 上的 `latest` 标签，默认策略下会先告警、正式发布时直接失败。因为那会让 `npm i <包名>` 装到的版本倒退、`latest` 标签被往回推。确认无误要强行发布时加 `--allow-downgrade`。
5. **推 tag 时固定按 `--bump-all` 语义发布**（见 §3.2.2）。手动 `workflow_dispatch` 仍由输入勾选控制。

> 由于规则 1，`git tag v0.6.1` 时 `@feng3d/path` 会从本地的 0.0.3 抬到 0.6.1 发布——本地版本落后于 npm 上的 0.0.8，抬到批版本号是预期行为。

> **推 tag 时实际走的是规则 5**（固定带 `--bump-all`），因为本仓库各包本地版本普遍落后于 npm，只按规则 1 会让规则 4 把整条 tag 路径拦死。细节见 §3.2.2。

### 3.2.1 `--bump-all`：保证每个包都发出新版本

默认策略下，版本已被占用的包会被跳过。若你希望**每个子包都发出去**（例如 `@feng3d/reactivity` 本地 1.0.12、npm 上已是 1.0.13，默认会跳过），加 `--bump-all`：

```bash
npm run release:packages -- --tag v0.6.1 --bump-all
# 先预演确认版本分配
node scripts/release-packages.mjs --dry-run --bump-all --tag v0.6.1 --no-build
```

它对每个包取 `base = max(本地版本, npm latest 标签, 目标版本)`：`base` 未被占用就直接用，否则沿该包自己的版本序列递进 patch 直到找到空位。

**为什么基准是 `latest` 标签而不是「版本号最大值」**：本仓库发过格式混乱的历史版本号。`feng3d` 在 npm 上有 91 个版本，其中包括 `201810.3.0` 这类日期式版本号——它在语义化比较里高于 `0.9.0`，而 npm 上的 `latest` 是 `0.9.0`。若按最高版本取基准，会算出 `201810.3.1` 并让 `latest` 从 0.9.0 跳过去，版本号体系直接失控。`latest` 代表「用户 `npm i` 实际装到的版本」，是唯一可靠的锚点。

实际效果（`--tag v0.6.1` 下的预演）：

| 包 | 本地 | npm latest | `--bump-all` 结果 |
|---|---|---|---|
| `@feng3d/math` | 0.6.0 | 0.8.4 | **0.8.5**（latest 已被占用，递进） |
| `feng3d` | 0.6.0 | 0.9.0 | **0.9.1**（不会跳到 201810.x） |
| `feng3d-editor` | 0.6.0 | 0.7.0 | **0.7.1** |
| `@feng3d/webgpu` | 0.1.0 | 0.1.4 | **0.6.1**（目标版本高于 latest，抬到目标版本） |
| `@feng3d/addons` | 0.6.0 | （未发布） | **0.6.1**（首次发布按目标版本） |

两条保护：

- **绝不降级**：结果永远不低于 `latest`，否则依赖方 `npm i` 拿到的版本会倒退。
- **不覆盖已有版本**：结果必定是 registry 上不存在的版本（否则 npm 会拒绝发布）。

预演时会逐包打印版本来源，便于核对：

```
  - @feng3d/event@0.8.5    （0.8.4 已被占用，递进到 0.8.5）
  - @feng3d/webgpu@0.6.1   （本地版本 0.1.0 落后，抬到目标版本 0.6.1）
  - @feng3d/addons@0.6.1   （@feng3d/addons 尚未发布过，按 0.6.1 首次发布；首次发布）
```

注意 `--bump-all` 会**写回 package.json 的版本号**（发布脚本在 `finally` 里还原成发布前内容，所以工作区不会被污染，但下一次仍会基于仓库里的旧版本号重新计算并再次递进）。若要长期使用，建议把选定的版本号正式提交进各包 `package.json`。

### 3.2.2 推 tag 为什么固定带 `--bump-all`

这是踩出来的：`git tag v0.6.2 && git push origin v0.6.2` 会**整条失败**。

推 tag 触发的工作流没有任何输入参数可用，走的是默认策略；而默认策略只比较「本地版本 vs tag 版本」、**不看 registry**：

```
本仓库现状：各包本地版本 0.6.0（`packages/*/package.json`），
            而 npm 上 latest 已到 0.8.x / 0.9.x（上一批发布推上去的）
tag v0.6.2 → 绝大多数包选定 0.6.2 → 低于它们各自的 latest
           → 触发规则 4「拒绝降级」→ 发布中止
```

实测一次性报出 13 条降级告警（`@feng3d/assets`、`@feng3d/math`、`feng3d`、`feng3d-editor`…），也就是说**「推 tag 发布」这条最主要的使用路径根本走不通**。

修法是让推 tag 固定按 `--bump-all` 语义发布：以 `max(本地版本, npm latest, tag 版本)` 为基准，只在该包自己的版本序列上递进 patch。既不降级（`latest` 不会回退），也不跳版（`feng3d` 是 0.9.2 而不是 201810.x）。手动 `workflow_dispatch` 仍由输入勾选控制，两条路径的预演与正式发布都用同一组参数。

`v0.6.2` 下的实际分配：

```
feng3d@0.9.2              @feng3d/math@0.8.6        @feng3d/reactivity@1.0.15
@feng3d/webgpu@0.6.2      @feng3d/path@0.6.2        @feng3d/addons@0.6.2
feng3d-editor@0.7.2       eslint-plugin-feng3d@0.6.2 …
```

### 3.3 发布顺序

按包间依赖做拓扑排序，被依赖者先发（`@feng3d/polyfill` → `@feng3d/math` → `feng3d` → `@feng3d/addons`…），保证下游包发布时上游已可用。

包间存在循环依赖（`feng3d` ↔ `@feng3d/terrain`、`feng3d` ↔ `@feng3d/particlesystem`），检测到环时打印警告并打破约束——registry 按名称解析依赖，环不阻塞发布顺序，只是无法满足全部先后关系。

### 3.4 发布任务做了什么

`scripts/release-packages.mjs` 对每个待发布包依次执行：

1. `npm run clean`（若存在）——先把上一轮产物清掉。像 editor 这种 `outDir` 与 `publicDir` 同为 `public/` 的包，不清理会让带哈希的历史产物一直堆积并被打进 tarball。
2. `npm run build`（若存在）。
3. 写 `package.json`：抬版本号，并把入口指向**实际存在的**构建产物。
4. `npm pack` + 内容校验（见 §4）。
5. `npm publish --access public`。
6. 还原 `package.json`（在 `finally` 里，失败也会还原）。

任一步失败即中止后续包，避免留下「发了一半」的状态。

发布结束后会把 JSON 报告写到 runner 临时目录（`--json /tmp/release-report.json`），供下一步生成 Release 正文。报告含每个包的版本与版本来源说明，见 §3.6。

### 3.5 需要配置的 secret

| Secret | 用途 | 必需 |
|---|---|---|
| `NPM_TOKEN` | npm Automation token（绕过 2FA），需覆盖 `@feng3d` 与 `feng3d` 两个 scope | **是**（缺失时工作流在凭证校验步骤直接失败并给出提示） |

**凭证校验放在 `verify` job**（推 tag 或手动非预演时执行），而不是 `publish`：token 失效时若等到 `publish` 才发现，前面已经白跑完 eslint + 全量单测 + 20 包构建与打包校验（约 10 分钟）。这一点是在实际踩过之后才调整的——第一次发布就因为 token 失效白跑了一整轮。

### 3.6 GitHub Release 的正文

推 tag 发布成功后会自动创建 GitHub Release，正文由
[`scripts/release-utils/release-notes.mjs`](../scripts/release-utils/release-notes.mjs) 生成，内容分两段：

**第一段：版本台账。** 用 `--bump-all` 时各包版本号互不相同（`feng3d@0.9.1`、`@feng3d/math@0.8.5`、`@feng3d/webgpu@0.6.1`…），而 tag 只有一个。只看 Release 标题没人知道这批到底发了哪些版本，所以逐个列出：

```
| 包 | 版本 | 版本来源 |
|---|---|---|
| `@feng3d/math` | `0.8.5` | 0.8.4 已被占用，递进到 0.8.5 |
| `@feng3d/webgpu` | `0.6.1` | 本地版本 0.1.0 落后，抬到目标版本 0.6.1 |
```

首次发布的包会被标出，末尾附一行可整批复制的 `npm i <25 个包@版本>`。

**第二段：自动变更说明。** `gh release create --notes-file` 与 `--generate-notes` 互斥，所以自动说明由脚本调
`POST /repos/{owner}/{repo}/releases/generate-notes` 取回后拼在台账之后（PR 归类、贡献者）。取不到时标注「（未能生成自动变更说明）」而不是静默省略；该接口失败不影响发布流程。

生成器只输出 markdown，不碰网络之外的东西，单元测试见 `scripts/test/ReleaseNotes.spec.ts`。

配置位置：仓库 Settings → Secrets and variables → Actions。

`GITHUB_TOKEN` 由 Actions 自动提供，用于最后创建 GitHub Release（`--generate-notes` 自动生成变更说明）；同名 Release 已存在时跳过。

---

### 3.7 Gitee 镜像同步（issue #107）

开发已切到 GitHub（`origin`），Gitee（`gitee` remote）降为**只读镜像**。同步由
[`scripts/sync-gitee.mjs`](../scripts/sync-gitee.mjs) 负责：fetch → 比对两侧 `master` 的 SHA → 不一致时 push → 再比对；`--dry-run` 只比对不推送。

**前置条件（需在 Gitee 网页上做一次，二选一）**：

| 方案 | 操作 | 说明 |
|---|---|---|
| ① 放开保护（推荐） | 「管理 → 分支设置」放开 `master` 的推送权限 | 实测推送被拒：`Auth error: No permission to push this protected branch`——**认证是通过的**，卡在保护分支 |
| ② 仓库镜像 | 「管理 → 仓库镜像管理」新建 **Pull** 方向镜像 | 自动从 GitHub 同步；官方提示同步超 30 分钟视为超时、大型仓库不建议，且 Pull 方向会**覆盖**目标分支 |

```bash
node scripts/sync-gitee.mjs --dry-run   # 只比对（本仓库当前处于"不一致"状态）
node scripts/sync-gitee.mjs             # 需要时推送并复核
```

退出码 0 表示两侧一致。失败结论与"下一步该做什么"由
[`scripts/sync-utils/gitee-sync.mjs`](../scripts/sync-utils/gitee-sync.mjs) 生成（纯函数，单测在
`scripts/test/GiteeSync.spec.ts`）：保护分支、认证失败、网络不可达会给出三条不同的可操作提示，
认不出的失败也有兜底文案，不会只丢一句 "push failed"。

> 注：Gitee 的 **API** 凭据在本机不可用（`GET /api/v5/...` 返回 401 `Access token does not exist`），
> 所以「改分支保护设置」这类**管理操作无法脚本化**，只能人工在网页上做一次；脚本只负责同步本身。

### 3.8 发布前的 issue 优先级复核（issue #286）

优先级标签**不会自我维持**。发布前**过一遍「阻塞」与「高」两档**，把躺着过期的处理掉
（已完成 → 关闭、重复 → 合并、已成非目标 → 改档）。低档的过期项危害有限，但这两档会直接影响排期。

```bash
# 漏标检测：任何开放 issue 没有优先级标签（或带了多个 / 非规范档位）都会非零退出并逐条列出
GITHUB_TOKEN=... node scripts/check-issue-priority.mjs

# 离线复现（不需要凭据）：先导出 JSON，再从文件读
node scripts/check-issue-priority.mjs --from tmp/issues-open.json
```

判定逻辑在 [`scripts/issue-utils/issue-priority.mjs`](../scripts/issue-utils/issue-priority.mjs)
（纯函数，单测在 `scripts/test/IssuePriority.spec.ts`）；档位定义与定级流程见
[ISSUE_PRIORITY.md](./ISSUE_PRIORITY.md)。

> 「漏标」不是假想问题：建立这套机制时实测抓到 **#337 没有优先级标签**——而它是在同一个会话里
> 刚创建的 issue。所以这条检查必须在**新建 issue 时**就跑（本地或 Action），不能只在发版前跑。

**建立这套机制时实测到的过期项**（下次复核先看它们还在不在）：
`#120`（ObjectView 配置系统，可能已由 #170 改为清单声明）、`#111` 与 `#280`（多人协作，疑似重复）、
`#109`（shader 编辑器，属 [POSITIONING.md](./POSITIONING.md) §5 明确的非目标）。

### 3.9 官网与示例预览 Pages（`.github/workflows/pages.yml`）

Pages 不属于 npm 发布（不发包、不建 Release），但它决定「合并到 master 的代码在哪里被看到」：

| 路径 | 内容 | 来源 |
|---|---|---|
| `/` | 官网静态站（docsify） | `packages/feng3d.com` |
| `/dev/` | dev 预览站 | `dev` 分支的 `packages/feng3d.com` |
| `/preview/engine/` | **引擎示例验收站** | `packages/feng3d/examples`（CI 中 `npx vite build`） |
| `/preview/webgpu/` | **WebGPU 示例验收站** | `packages/webgpu/examples`（`npm run build --workspace webgpu-examples`） |
| `/preview/editor/` | **编辑器只读预览** | `packages/editor`（`npm run build --workspace feng3d-editor`） |
| `/docs-site/` | **虚拟几何文档站**（#1064，2026-12-22 授权部署） | `docs-site/` + `docs/` 单一来源（`node scripts/check-docs-site.mjs` 构建到 `tmp/docs-site-dist` 并静态校验后复制到 `_site/docs-site/`；不替换旧站与 `/preview/`） |

- **触发**：`push` 到 `main` / `master` / `dev` 一律重新组装并部署；PR 只在改动
  `packages/feng3d.com/**`、两个 `examples` 目录、`packages/editor/**`、`docs-site/**`、`docs/**`、`scripts/build-docs-site.mjs`、`scripts/check-docs-site.mjs` 或本工作流时触发，且**只构建、不部署**（验证组装脚本本身没坏）。
- **合并即验收**：master 合并后打开 <https://feng3d-labs.github.io/feng3d/preview/>，
  页面显示本次构建的 commit SHA，两个入口分别对应引擎示例与 WebGPU 示例。
- **不再有「版本号门禁」**：旧规则是 `packages/feng3d.com/package.json` 版本号不变则跳过部署；
  现在示例预览必须随每次合并更新，所以 master / dev 推送一律部署（该版本号仍决定站点页脚显示，
  见 [packages/feng3d.com/README.md](../packages/feng3d.com/README.md)）。
- **安全阀**：正式分支、示例或编辑器产物缺少入口 `index.html`（或文档站缺少 `index.html`/`docs/README.md`）时直接失败，拒绝用空站点覆盖线上 Pages。
- **虚拟几何文档站（#1064 Phase C，2026-12-22 授权部署）**：组装步骤运行 `node scripts/check-docs-site.mjs`（静态校验：必需产物/docsify 配置/单一来源同步/站内链接/导航覆盖/示例链接格式/无本机路径），通过后复制 `tmp/docs-site-dist/` 到 `_site/docs-site/`；公开地址 <https://feng3d-labs.github.io/feng3d/docs-site/>；`/preview/` 入口页新增文档站链接；回滚/复验见 [virtual-mesh-docs-site.md](./virtual-mesh-docs-site.md) §7.3（revert `pages.yml` 文档站块即可让 `/docs-site/` 404，不影响旧站与 `/preview/`）。
- **本地等价命令**：在 `packages/feng3d/examples` 下 `npx vite build --config vite.config.ts`；
  `npm run build --workspace webgpu-examples`；`npm run build --workspace feng3d-editor`；`node scripts/check-docs-site.mjs`（文档站构建 + 静态校验）。
- **编辑器预览边界**：`/preview/editor/` 使用内置默认场景，可浏览场景、层级、属性、地形与 ObjectView
  UI；没有 Node 宿主，因此项目读写、保存/导入/导出、宿主构建、本地 patch 与 AI 桥接不可用。该路径会主动
  跳过宿主探测和桥接请求，不把正常降级显示成 4xx 错误；宿主启动的完整编辑器不受影响。

---

## 4. 打包内容校验

发布前会校验 tarball 对使用者确实可用，任一不通过即失败：

1. tarball 非空、含 `package.json`；
2. 发布时 `package.json` 指向的每个入口文件（`main` / `module` / `types`）都真的在 tarball 里；
3. 入口所在目录被 `files` 字段覆盖；
4. 含 `src/` 目录（本仓库采用**源码发布策略**：入口指向 `./src/index.ts`，下游按源码引用，见 AGENTS.md 第 14 章）。

### 4.1 已修的真实缺陷：`eslint-plugin-feng3d` 发布后不可用

`packages/eslint-plugin-feng3d` 的 tsconfig 是 `noEmit: false` + `outDir: "dist"`（27 个包里唯一真正产生产物、入口指向 `dist/` 的包），但它的 `files` 字段是 `["src", "lib"]`——**没有 `dist`**。

后果：发布出去的包里根本没有 `dist/index.js`，而 `main` / `exports.import` 都指向它，安装方一 `import` 就报模块不存在。这个包能发布成功，却完全不可用。

已修：`files` 改为 `["src", "dist"]`，并在发布脚本里加上第 3 条校验，防止同类问题再次溜过去。

---

## 5. 编辑器（`feng3d-editor`）的发包

编辑器与前 19 个库包形态不同：它是 **Web 应用**（Vue 3 + Vite 多页面入口 `index.html` / `run.html`），不是可 `import` 的库。

### 5.1 修正过的发布字段

| 字段 | 修正前 | 修正后 | 原因 |
|---|---|---|---|
| `files` | `dist`, `libs`, `src`, `packages`, `index.js`, `run.js`… | `bin`, `public`, `src`, `projects`, `resource`, `favicon.ico`, `index.html`, `run.html` | vite 产物在 `public/`，原 `files` 里没有它，发布的是空壳；`libs` / `index.js` / `run.js` 在仓库里并不存在 |
| `main` / `module` / `types` | `main.js`(已发布) / `lib/index.es.js` / `dist/index.d.ts` | 移除 | 这三个路径在仓库里都不存在，且编辑器不应被当作库导入 |
| `bin` | 无 | `feng3d-editor` → `./bin/serve.mjs` | 从 npm 安装后没有 dev server，需要能直接跑起来 |
| `clean` | `rimraf "{lib,dist}"` | `rimraf lib dist public` | 清理真实存在产物目录 |
| `start` | 无 | `node ./bin/serve.mjs` | 与 `bin` 一致 |

### 5.2 使用方式

```bash
npx feng3d-editor                 # 默认 http://127.0.0.1:3000
npx feng3d-editor --port 8080 --open
```

[`packages/editor/bin/serve.mjs`](../packages/editor/bin/serve.mjs) 是零依赖静态服务器（只用 Node 内置模块），服务 `public/`：

- 目录请求补 `index.html`；未命中的路径回落到 `index.html`（前端路由友好）
- 路径越界防护：请求逃出根目录时按越界处理，**不返回根目录外的文件**
- 只接受 `GET` / `HEAD`

---

## 6. 已知缺口（未纳入 CI，需要单独处理）

| 缺口 | 现状 | 影响 |
|---|---|---|
| 其余示例工作区类型错误 | `webgpu/examples` 与 `feng3d/examples` 均已清零并通过 `types:packages` 进入 CI（见 §1.2）；`filesystem/examples` 仍有 1 条 `TS5107` 配置弃用，`objectview` 与 `reactivity` 为 0 | 根上的 `npm run types:workspaces` 仍不能整体通过；`filesystem/examples` 暂未纳入类型门禁 |
| 库源码类型错误（被 editor 深检暴露） | **15 条已进精确白名单**（issue #360）：`check-editor-types.mjs` 按「路径 → 允许条数」白名单，**白名单之外的主仓错误一律失败**；其中 `polyfill/ClassUtils.ts` 的 2 条是**两套 tsconfig 严格度差异造成的固有假阳性**（那两行 `@ts-expect-error` 在 polyfill 自己的 tsconfig 下必需，不能删），其余 13 条是真待办 | 白名单**过松或已无对应错误时会告警**（防止它被当垃圾桶越写越宽）|
| 源码发布策略的下游要求 | 发布包入口指向 `./src/index.ts`，`exports` 只有 `import` / `types`，无 `require` | 下游必须是能编译 `node_modules` 里 TS 源码的打包器（如 Vite）；纯 Node / 老 webpack 用不了 |
| 编辑器包体积 | tarball 781 个文件（含 `src`、`projects`、`resource`） | 安装体积偏大；如需精简可收窄 `files` |
| 各包版本号历史混乱 | `feng3d` 发过日期式版本号（如 `201810.3.0`），且本地版本普遍落后于 npm（本地 0.6.0 vs npm latest 0.9.0） | 版本号无法用来推断新旧；发布与打包校验都以 npm `latest` 标签为锚点（见 §3.2.1） |
| e2e 与像素基线 | 行为层已进 CI：`editor-e2e` job 跑 `e2e/particlesystem.spec.ts`；#1063 新增 `virtual-mesh-e2e` job（无 GPU 行为层：虚拟几何 **8 场景**就绪/回退状态/资产/回退提示/0 error + 资产交接 2 用例）；**像素层、画布黑屏与流式收敛断言只在真实 GPU 上运行**（托管 runner 无 GPU，其 SwiftShader 设备数秒后被回收、画布黑且收敛等待卡在提交帧；`e2e/examples.spec.ts` / `e2e/webgpuExamples.spec.ts` 像素套件未进 CI） | 托管 CI 发现不了像素级视觉回归；完整基准/像素判据需自托管 GPU runner 或按环境分基线（Phase C；见 virtual-mesh-ci-matrix.md §1.2） |
| `EFFECT_INVENTORY.md` 一致性校验 | ✅ 已落地（#79）：`node scripts/check-effect-inventory.mjs` 进质量门禁 | 清单与代码脱节即失败 |

---

## 7. 本地怎么跑同一套检查

```bash
npm ci

# `npm run ci` 只是 quality job 的**子集**（lint:ci + 示例入口可解析 + test:coverage +
# types:packages + build:packages + release:dry-run；lint:ci 还会顺带跑 gates:host、
# check-math-no-class、check-readonly-array-fields、check-pure-modules 与 check-register-logic-factory）。它**不含** R1/R2/R3/R5/R9/R11 的那批脚本、lint:examples、
# 分包覆盖率一致性、工作区污染检查——逐条对照见 §2.1，要完整复现 quality job 就按 §2.1 的步骤顺序挨个跑。
npm run ci

# 单独跑（括号里是 §2.1 的步骤号）
npm run lint:ci          # eslint，零警告（含 gates:host 22 条宿主门禁 + check-math-no-class + check-doc-stale-assertions + check-readonly-array-fields + check-pure-modules + check-register-logic-factory + check-duplicate-implementations + check-package-counts + check-license-compliance）
npm run lint:examples    # 示例 eslint（examples/src/**/*.ts，零警告，§2.1 第 9 步）
node scripts/check-examples-imports.mjs   # 示例入口可解析（等价 Vite dev 的依赖扫描）
node scripts/check-docs-links.mjs         # 文档相对链接（第 2 步）
node scripts/check-effect-inventory.mjs   # R5（第 3 步）
node scripts/check-module-side-effects.mjs --strict   # R2（第 4 步）
node scripts/check-tree-shaking.mjs       # R2 产物级（第 5 步）
node scripts/check-node-import.mjs         # R2 运行时冒烟：Node 里 import 三个包入口（第 6 步）
node scripts/check-doc-status-labels.mjs  # R11（第 7 步）
node scripts/check-layer-deps.mjs         # R1（第 8 步）
node scripts/check-strict-dirs.mjs        # R6（第 10 步）
node scripts/check-strict-packages.mjs    # R6（第 11 步）
node scripts/check-layer-direction.mjs    # R1（第 12 步）
npm run test:coverage    # 全量单元测试 + 覆盖率门禁（四项阈值 + 虚高自检 + 按包地板，阈值与现状见 §1.3 / §1.3.1，第 13 步）
node scripts/coverage-by-package.mjs --check   # §1.3 覆盖率表一致性（第 14 步）
node scripts/coverage-by-package-floors.mjs    # §1.3.1 按包地板（已含在 `npm run test:coverage` 末尾，这里供单独复跑）
# 两次覆盖率产物的逐行差异（issue #642）：产物在 coverage/ 下，CI 上从 run 的 artifact 下载
node scripts/coverage-diff.mjs <A>/coverage-final.json <B>/coverage-final.json --package feng3d
npm run test:run         # 只要测试结果、不要覆盖率门禁时用这个
npm run types:packages   # 26 个包类型检查（第 15 步；另检查 webgpu-examples 与 feng3d-examples；editor 无 types 脚本，它走 vue-tsc）
npm run build:packages   # 27 个包构建（本地超集；CI 第 16 步只构建 editor，见 §2.1）
node scripts/check-toplevel-new.mjs       # R2 其余模块级 new（第 17 步）
node scripts/check-imperative-construction.mjs   # R3（第 18 步）
node scripts/check-math-no-class.mjs      # math 数值 / 几何禁 class（无独立步骤，只在 prelint:ci 里跑，issue #964）
node scripts/check-doc-stale-assertions.mjs    # 文档形态 / 计数断言防腐化（issue #604；math README 示例 tsc + 真跑、marker 计数对脚本实测、API_MIGRATION 形态表自洽；仅经 prelint:ci）
node scripts/check-readonly-array-fields.mjs      # 只读形状：属性 + 数组（§11.1 / §11.6，issue #605 / #625；仅经 prelint:ci）
node scripts/check-pure-modules.mjs      # R13 纯函数层（仅经 prelint:ci）
node scripts/check-register-logic-factory.mjs     # registerLogic 只接受工厂函数（issue #653；无独立步骤，只在 prelint:ci 里跑）
node scripts/check-duplicate-implementations.mjs  # 重复实现 / 孤儿副本（issue #596；无独立步骤，只在 prelint:ci 里跑）
node scripts/check-package-counts.mjs     # 包数量写死数字（issue #593；无独立步骤，只在 prelint:ci 里跑）
node scripts/check-license-compliance.mjs # #1057 许可与合规基础（无独立步骤，只在 prelint:ci 里跑；也可单跑 `npm run check:license`）
node scripts/check-bundle-size.mjs        # R9（第 19 步）

# 虚拟几何 M2 工程化（#1063 Phase A + Phase B，见 §2.4 与 virtual-mesh-ci-matrix.md）
node scripts/vm-asset-pipeline.mjs --out tmp/vm-asset-pipeline --res 32   # 离线资产链路（Linux/WSL2 g++ + Node 22；含确定性世界包）
npm run check:virtual-mesh-bench          # 离线校验性能基线文件 schema/常量/权威绑定/阈值
PLAYWRIGHT_HEADLESS=1 npm run test:e2e:virtual-mesh   # 8 个虚拟几何场景 e2e（真实 GPU 7 张像素基线 + 回退行为层；无 GPU 自动降级行为层）
PLAYWRIGHT_HEADLESS=1 npm run test:e2e:virtual-mesh:handoff   # CI 构建资产 artifact 浏览器交接（需先 --prepare-e2e）
node scripts/verify-virtual-mesh-asset-handoff.mjs --dir tmp/vm-asset-artifact   # 资产 artifact 离线校验（sha256/解码/脱敏/干净 head）
npm run bench:virtual-mesh:m2 -- --out tmp/vm-bench/bench.json   # 轻量基准（需 dev server；软件渲染加 --adapter swiftshader --allow-software）
node scripts/check-virtual-mesh-bench.mjs --measured tmp/vm-bench/bench.json   # 硬门禁 + 环境相关性能阈值比较

# 发布预演（安全，不发布）
npm run release:dry-run -- --force

# 只预演某几个包
node scripts/release-packages.mjs --dry-run --force --tag v0.6.1 --include feng3d --include feng3d-editor
```

`scripts/release-packages.mjs` 的完整参数：

| 参数 | 说明 |
|---|---|
| `--dry-run` | 只构建 + 打包校验，不发布 |
| `--tag <tag>` | 目标版本来源（默认取根 `package.json` 的 version） |
| `--since <ref>` | 只处理自该 git ref 以来有改动的包 |
| `--include <包名>` / `--exclude <包名>` | 选择/排除包，支持目录名或 npm 包名，可重复 |
| `--no-build` | 跳过各包 `build` 脚本 |
| `--force` | 即使 registry 上已有同版本也走打包校验（仅限配合 `--dry-run`） |
| `--bump-all` | 保证每个候选包都发出版本：落后的抬到目标版本，已占用的沿该包版本序列递进 patch，**绝不降级**（见 §3.2.1） |
| `--allow-downgrade` | 允许发布低于 npm `latest` 的版本（默认拒绝，避免 `latest` 标签回退） |
| `--json <文件>` | 输出 JSON 结果报告 |

## 8. PR 预览（示例验收，方案 A：按需触发 + 最小范围构建）

主站 Pages 每个分支只有一个部署，多个 PR 的预览无法并存，因此另起一个仓库
**`feng3d-labs/feng3d-previews`**（public，gh-pages 分支，GitHub Pages 源 = gh-pages /）。
每个同仓库分支的 PR 各占一个目录：

- 预览地址：`https://feng3d-labs.github.io/feng3d-previews/preview/pr-<号>/`
- 目录结构：`engine/`（`packages/feng3d/examples`）、`webgpu/`（`packages/webgpu/examples`）、
  `editor/`（`packages/editor`），外加 CI 生成的 `index.html` 与 `meta.json`
- `meta.json` 记 `pr` / `sha` / `builtAt` / `title` / `apps` / `targets`（`targets` 是本次按标签 /
  dispatch 只构建的单个示例页，如 `{ app: "webgpu", entry: "src/webgpu/virtualMeshCapabilitySpike/index.html" }`；
  整站构建时为空数组）；清理只按 `builtAt` 与 PR 状态判过期，不依赖 `targets`

### 8.1 按需触发（`preview` label / 手动 dispatch，issue #1069）

**默认不再对普通代码 PR 自动构建 / 发布预览**——只修 bug 的 PR 只跑既有 lint / 类型检查 / 单测
（`ci.yml`），不再整套构建 `engine + webgpu + editor`。

- `pull_request`（opened / synchronize / reopened / ready_for_review / labeled / unlabeled）：
  只对**同仓库分支、非 draft、且带 `preview` 或 `preview:<目标>` 标签**的 PR 运行。
  未带标签时先跑的 `gate` job 明确 **skipped（不失败）**，并在 job summary / notice 里说明原因和开启方式；
  fork PR 同样跳过（拿不到 secret，也不会把 deploy key 暴露给 fork 代码）。
  路径未命中 workflow `paths` 的 PR 不会触发（`paths` 含 `scripts/preview-*.mjs`，但不含其它 `scripts/` 或 `docs/` 改动），
  需要预览时用 `workflow_dispatch` 回填。
- `gate` 判定逻辑抽在 `scripts/preview-gate.mjs`（判据单一来源，标签规则与 `scripts/preview-plan.mjs` 共用
  `hasPreviewTrigger`）：优先级为「缺少 PR 号报错 → fork 跳过 → Draft 跳过 → 无 preview 标签跳过 → 放行」；
  `workflow_dispatch` 由门禁直接放行（fork / draft 仍由 `preview` job 的解析步骤校验）。
  单测 `scripts/test/previewGate.spec.ts` 覆盖 Draft / 非 Draft 无标签 / `preview` / `preview:<目标>` / fork /
  `workflow_dispatch` / 判定优先级与 `GITHUB_OUTPUT` / `::notice` / job summary 输出；workflow 的 `gate` job
  只稀疏检出 `scripts/` 并调用该脚本（job 级权限 `contents: read`、不读取任何 secret）。
- `unlabeled`：移除标签会重新评估 gate（没有 `preview` / `preview:*` 标签时跳过并说明，不构建新预览）；
  **不会自动删除已发布的预览目录**——仍按保留期清理，或在验收完成后手动运行 cleanup workflow `pr=<号>`。
- `workflow_dispatch` 输入 `pr`：手动构建指定 PR 的预览（仅同仓库分支、非 draft）；可选输入
  `app` / `example` 指定目标。回填检出 `refs/pull/<pr>/head`，但组装 / 规划脚本
  （`scripts/preview-site.mjs`、`scripts/preview-plan.mjs`）**一律取 master 版本**；若 master 尚未包含
  `scripts/preview-plan.mjs`，回填自动回退为旧版全量构建。
- 同一 PR 的新运行会取消旧运行（job 级 `concurrency`，只对真正要构建的预览生效），只保留最新一次构建；
  不同 PR 推送冲突时 `git pull --rebase` 后重试 3 次。只写自己的 `preview/pr-<号>/`，其他目录原样保留。
- 凭据：secret `PREVIEWS_SSH_KEY`（与 feng3d-previews 的 deploy key 配对的私钥，
  deploy key 需勾选 Allow write access）。缺失时工作流显式失败，不会静默跳过；`gate` job 不读取任何 secret。

### 8.2 构建目标与最小范围

目标来源（优先级从高到低）：

| 来源 | 写法 | 构建范围 |
|---|---|---|
| `workflow_dispatch` 输入 `example` | 示例名 / 目录名 / 入口路径（如 `virtualMeshCapabilitySpike`、`src/material/WaterMaterialTest.html`） | 只构建该单个示例页（可配合 `app` 限定子站） |
| `workflow_dispatch` 输入 `app` | `engine` / `webgpu` / `editor` / `all`（`auto` 为默认，按标签或路径推断） | 对应子站整站；`all` = 旧版三站全量 |
| PR 标签 `preview:<目标>`（可多个） | `preview:engine` / `preview:webgpu` / `preview:editor` | 对应子站整站 |
| PR 标签 `preview:all` | — | 三站全量（旧行为） |
| PR 标签 `preview:vm` | VM 别名 | 只构建 `packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/index.html` 与必要共享 chunk |
| PR 标签 `preview:<示例名>` | 示例文件名 / `index.html` 所在目录名 / 入口相对路径 | 只构建该单个示例页；重名（如 `index`）会报错要求给更具体的入口路径 |
| 只有 `preview` 标签 / `workflow_dispatch app=auto` | — | 按改动路径推断最小子站 / 示例（见下） |

只带 `preview` 标签时的路径推断（判据实现与单测：`scripts/preview-plan.mjs` / `scripts/test/previewPlan.spec.ts`）：

- 命中某个示例的 `.html` / 同名 `.ts` / 同目录 `index.html`（如 VM 原型 PR）→ **只建该示例页**；
- 命中 examples 的共享文件 / 配置 / 资源 → 该子站整站；
- 命中 `packages/editor/**` → 只建编辑器；
- 命中 `packages/webgpu/**` → 只建 WebGPU 示例；命中 `packages/tsl|reactivity|watcher` → WebGPU + 引擎示例；
- 命中引擎 / 其他公共包 → 只建引擎示例；
- 命中根 `package.json` / `package-lock.json` / 本 workflow → 三站全量（影响所有构建，按全量处理）；
- 一个子站都没命中（例如只改 `docs/`）→ 默认只建引擎示例（预览主体）。

单示例过滤通过环境变量 `FENG3D_PREVIEW_ENTRIES`（逗号分隔的入口相对路径，相对 examples 根目录）
传给两个 examples 的 vite 配置：只构建目标入口 + 必要共享 chunk，并**始终保留根 `index.html`**
（预览站以 `<app>/index.html` 判断子站存在）；不设置该变量（含 `pages.yml` 主站构建）时行为完全不变。
未知入口 / 未知示例 / 重名示例会**显式失败**，不会静默退化成全量构建或发布空产物。

### 8.3 与旧行为对比

| 维度 | 改前（#1069 之前） | 改后 |
|---|---|---|
| 触发条件 | 任意同仓库非 Draft PR 命中 `paths` 即自动构建 | 必须带 `preview`（或 `preview:<目标>`）标签，或手动 `workflow_dispatch`；未带标签明确 skipped 并说明；移除标签（`unlabeled`）重新评估但不自动删已发布预览 |
| 构建范围 | engine 必建 + webgpu / editor 按路径尽量建（小 bugfix 也整套） | 只构建目标子站 / 目标示例页（VM PR 只建 VM demo 页 + 必要 chunk） |
| 未重建的子站 | 只有 webgpu / editor 可能沿用上一次构建 | 三个子站都按本次构建标记决定，未重建的沿用上一次构建 |
| 预览评论 / 入口页 | 列出目录里存在的子站 | 额外列出本次目标示例页的直达链接（`meta.json.targets`） |
| 保留与清理 | 开放 PR 不自动删；合并 / 关闭后 30 天清理 | 不变（`pr-preview-cleanup.yml` 判据兼容 `meta.json.targets`） |
| 主站 Pages | `pages.yml` 独立部署 | 不变（未设置 `FENG3D_PREVIEW_ENTRIES` 时构建行为完全一致） |

### 8.4 工作流与脚本

| 文件 | 职责 |
|---|---|
| `.github/workflows/pr-preview.yml` | `gate` 调用 `scripts/preview-gate.mjs` 判断 preview label / 同仓库 / draft → 规划目标 → 只构建目标子站或示例页 → 推送 `preview/pr-<号>/` 并更新 PR 预览评论 |
| `.github/workflows/pr-preview-cleanup.yml` | 每天 03:00 UTC 只清理超过保留期且 PR 已合并 / 关闭的预览；开放 PR 不自动删；手动触发默认 dry-run |
| `scripts/preview-gate.mjs` | 按需触发门禁判定（fork / Draft / 无 preview 标签 / `preview:*` / `workflow_dispatch`，输出 `run`、`reason`、`::notice` 与 job summary），单测 `scripts/test/previewGate.spec.ts` |
| `scripts/preview-plan.mjs` | 预览目标规划（标签 / dispatch / 路径 → 子站、入口、目标示例页与 GitHub outputs），单测 `scripts/test/previewPlan.spec.ts` |
| `scripts/preview-site.mjs` | 生成预览目录的 `meta.json` 与入口 `index.html`（只列真实存在的子站；支持 `--target` 目标示例页直达链接，转义 PR 标题），单测 `scripts/test/previewSite.spec.ts` |
| `scripts/preview-cleanup.mjs` | 清理判据（可本地干跑），单测 `scripts/test/previewCleanup.spec.ts` |

### 8.5 本地验证（不构建整站、不发布）

```bash
# 0) gate 判定（可本地复算跳过 / 放行与原因；单测见 scripts/test/previewGate.spec.ts）
node scripts/preview-gate.mjs --event pull_request --pr 42 --labels "" --draft false \
  --head-repo feng3d-labs/feng3d --repo feng3d-labs/feng3d
node scripts/preview-gate.mjs --event pull_request --pr 42 --labels "preview,preview:vm" --draft false \
  --head-repo feng3d-labs/feng3d --repo feng3d-labs/feng3d

# 1) 只看规划结果（VM PR 只带 preview 标签 → 应输出 webgpu 的单个示例页）
printf '%s\n' 'packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/index.ts' > /tmp/changed-files.txt
node scripts/preview-plan.mjs --event pull_request --labels "preview,preview:vm" \
  --changed-files /tmp/changed-files.txt --json

# 2) 只构建 VM 示例页（产物在 packages/webgpu/examples/public，含根 index.html 与必要共享 chunk）
cd packages/webgpu/examples
FENG3D_PREVIEW_ENTRIES=src/webgpu/virtualMeshCapabilitySpike/index.html npx vite build
cd ../../..

# 3) 模拟预览组装（把 public 拷进临时目录并生成 meta.json / index.html）
mkdir -p /tmp/preview/pr-42/webgpu
cp -a packages/webgpu/examples/public/. /tmp/preview/pr-42/webgpu/
node scripts/preview-site.mjs --out /tmp/preview/pr-42 --pr 42 --sha <commit> \
  --title "VM demo" --built-at 2026-01-01T00:00:00Z \
  --url https://feng3d-labs.github.io/feng3d-previews/preview/pr-42/ \
  --target webgpu:src/webgpu/virtualMeshCapabilitySpike/index.html
```

`gate` 判定逻辑已由 `scripts/preview-gate.mjs` + 单测覆盖（也可按上面第 0 步本地复算）；workflow 的
gate job 装配、`concurrency` 取消、真实推送与 PR 评论属于 GitHub Actions 行为，需在**非 Draft PR**
上加 `preview` 标签或手动 `workflow_dispatch` 线上验证；本地可验证门禁、规划脚本、vite 单示例构建、
预览组装与清理判据。

本地干跑清理（对着任意 gh-pages 检出目录）：

```bash
# 只列不删：status-file 由清理 workflow 用 gh api 采集
node scripts/preview-cleanup.mjs --root <gh-pages 检出目录> --status-file <status.json> --dry-run

# 验收完成后的精确删除（按目录名，不看状态与 builtAt）
node scripts/preview-cleanup.mjs --root <目录> --pr 42

# 一次性复算：把「现在」固定住（测试用）
node scripts/preview-cleanup.mjs --root <目录> --now 2026-02-01T00:00:00Z --dry-run
```

状态文件格式是 `{ "<PR 号>": "open" | "merged" | "closed" | "unknown" }`。定时模式只处理
`preview/pr-<号>/`，并且要求 PR 状态明确、`meta.json.builtAt` 可解析；开放 PR、状态未知目录、
非 `pr-<号>` 的人工目录（包括带 meta.json 的 `preview/demo-*`）以及 `preview/` 之外的文件一律不自动删。

### 8.6 预览生命周期与手动删除（2026-12-11 更新）

| PR 状态 | 自动清理 |
|---|---|
| 开放 | **永不自动删**，无论预览构建多久，避免等待验收时被回收 |
| 已合并 | 默认保留 30 天；超过后由每天 03:00 UTC 定时任务删除 |
| 已关闭但未合并 | 默认保留 30 天；超过后由定时任务删除 |
| 状态查询失败 / 人工 demo | 保留并告警，绝不按年龄猜测 |

- 统一调整保留期：仓库 **Settings → Secrets and variables → Actions → Variables** 新增
  `PR_PREVIEW_RETENTION_DAYS`（天）。
- 单次调整：手动运行 cleanup workflow 时填写 `max_age_days`，默认 30。
- 验收完成后立即删某个 PR：Actions 页面打开 **PR preview cleanup → Run workflow**，
  填 `pr=<号>`、`dry_run=false`。指定 PR 模式忽略保留期与 PR 状态，只删除
  `preview/pr-<号>/`；建议先用 `dry_run=true` 查看判定日志。
- 日常 dry-run：不填 `pr`（或让号码留空）、保持 `dry_run=true`。job summary 会列出每个目录的
  `[将删除]` / `[保留]` / `[跳过]` 与理由，但不会改动 gh-pages。
- workflow **不挂** `pull_request: closed` 事件；PR 合并动作本身不会触发删除。

**体积上限说明**：主站构建通过 `actions/upload-pages-artifact` 交给 Pages，单个 Actions artifact
上限为 **10 GB**。2026-12-11 曾出现预览站体积超过旧 1 GB 上限导致构建失败，随后已改为 Actions
artifact 部署；这与 PR 预览目录保留多少天是两件事。PR 预览仍按“验收后清理”维护，不回到固定的
7 天硬删。
