# 虚拟几何许可与合规说明（M1 #1057）

> 状态：**现行**。本文件是 M1 issue [#1057](https://github.com/feng3d-labs/feng3d/issues/1057)（许可与合规基础）的仓库内中文合规说明：记录对 `webgpu-virtual-mesh`（Apache-2.0，锁定 commit `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`）的实际复用范围、文件归属与许可映射、Apache-2.0 义务履行证据、商标与命名规避、素材 credits、审计发现的缺口与修复，以及可重复复检步骤。

- 关联 issue：[#1057](https://github.com/feng3d-labs/feng3d/issues/1057)（M1 里程碑 #10）
- 第三方声明：[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)
- 许可证副本：[LICENSE-APACHE-2.0](../LICENSE-APACHE-2.0)（上游原件副本，11,357 B）
- feng3d 自身许可：[LICENSE](../LICENSE)（MIT，未改动）
- 相关文档：[virtual-mesh-prototype.md](./virtual-mesh-prototype.md)（复用清单/架构映射，§5 许可与合规）、[virtual-mesh-offline-pipeline.md](./virtual-mesh-offline-pipeline.md)（#1053）、[virtual-mesh-webgpu-spike.md](./virtual-mesh-webgpu-spike.md)（#1054）
- 可重复门禁：`node scripts/check-license-compliance.mjs`（已挂根 `package.json` 的 `prelint:ci`，随 `npm run lint:ci` 进 CI）

## 1. 目标与范围

**目标**：在复用 VM 代码/工具/着色器前把 Apache-2.0 义务履行到位（许可证副本、署名与来源、修改声明、第三方声明），确保 feng3d（MIT）合法合规地包含来自 Apache-2.0 的内容，并避免受保护的引擎/产品名称混入新增内容。

**本任务范围**：

- 全量审计当前 `master` 上所有 VM 相关文件（`tools/vgm-builder/`、`tools/vgm-offline/`、`packages/webgpu/` spike 与 fixtures、`docs/virtual-mesh-*.md`、`THIRD_PARTY_NOTICES.md`、`LICENSE-APACHE-2.0`）的许可合规性。
- 补齐缺口：`THIRD_PARTY_NOTICES.md` 补齐归属与素材说明、清理本地路径残留、新增可重复的许可/商标/声明/资产检查门禁、更新相关文档（合规结论、文件归属、如何复检）。
- 只做许可声明、文档与检查门禁的最小改动；不改既有功能代码（除文件头声明文字）为实现。

**非目标（留到 M2）**：

- npm 发布包自动许可检查与发布流程集成 → **#1063**、**#1064**。
- 全依赖许可清单化与发布前合规审计 → **#1063**。
- 上游 VM 许可/commit 变更跟踪流程 → **#1063**。
- 运行时/算法功能 → #1055/#1056 由各自任务负责；完整单元测试与边缘情况覆盖 → **#1065**（M1 原型阶段不因缺少完整单测/边缘覆盖阻塞，见验收规范 §3.4）。

## 2. 合规结论（2026-12-16 审计）

| 审计项 | 结论 | 证据 |
|---|---|---|
| `LICENSE-APACHE-2.0` 与上游 `LICENSE` 逐字节一致并保留 | ✅ 通过 | 11,357 B；sha256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`（与上游 `563e2b04` 原件一致） |
| 根 `LICENSE`（feng3d MIT）保持不动 | ✅ 通过 | sha256 `fe1e2df99cbb11f3c5fb9adb89f840dbfb8485360f96b170ea02a751a2c960ae` |
| `THIRD_PARTY_NOTICES.md` 登记完整（来源 URL / commit / 署名 / 无 NOTICE 事实 / 使用范围 / 修改说明与日期 / 未复用范围） | ✅ 通过（已补齐缺口） | [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)；无重复行、无遗漏的已入库复用文件 |
| 所有复用/改写/原文 fixture 文件头含显著修改声明（来源 URL/commit/日期/NOTICES 指针） | ✅ 通过 | 10 个文件全部含声明（脚本逐文件校验，缺少列表为空） |
| 商标与命名规避：VM 相关新增内容禁用词 0 命中 | ✅ 通过 | `node scripts/check-license-compliance.mjs`（扫描范围见 §5） |
| 无本地绝对路径残留 | ✅ 通过（已清理 1 处） | 清理 `compress-textures.py` 头与声明中的本地挂载路径字样；脚本扫描 0 命中 |
| 大资产/二进制未入库 | ✅ 通过 | VM 相关目录无二进制/大资产；最大文件为 `tools/vgm-builder/cluster_dag.hpp`（128,926 B 文本源码）；生成物由 `.gitignore` 排除 |
| 第三方素材 credits | ✅ 通过（已补齐说明） | 仓库内无第三方素材文件；Poly Haven `coastal_cliff_01`（CC0 1.0）仅本地冒烟、不随仓库分发，credits 已记录 |
| 新包许可声明与实际第三方代码一致 | ✅ 通过（原型阶段无新包） | `@feng3d/webgpu` 仍为 MIT；VM fixture 仅在 `test/`，不在 `packages/webgpu/package.json` 的发布 `files`（`src`/`lib`）内 |
| 可重复检查门禁 | ✅ 已新增并接入 `prelint:ci` | `scripts/check-license-compliance.mjs`；随 `npm run lint:ci` 进 CI |

## 3. 文件归属与许可映射

### 3.1 已入库的复用/改写/原文文件（10 个，与 `THIRD_PARTY_NOTICES.md` 逐行对应）

| 本仓文件 | 上游 VM 路径（commit `563e2b04…`） | 类别 | 文件头修改声明 | NOTICES 登记 | 许可处理 |
|---|---|---|---|---|---|
| `tools/vgm-builder/main.cpp` | `tools/vgm-builder/main.cpp` | 原样 vendor（仅加声明头） | 有 | 有 | Apache-2.0：保留副本 + 声明 + 登记 |
| `tools/vgm-builder/cluster_dag.hpp` | `tools/vgm-builder/cluster_dag.hpp` | 原样 vendor（仅加声明头） | 有 | 有 | 同上 |
| `tools/vgm-builder/meshlet_partition.hpp` | `tools/vgm-builder/meshlet_partition.hpp` | 原样 vendor（仅加声明头） | 有 | 有 | 同上 |
| `tools/vgm-builder/vgm_format.hpp` | `tools/vgm-builder/vgm_format.hpp` | 原样 vendor（仅加声明头） | 有 | 有 | 同上 |
| `tools/vgm-builder/mesh_gen.hpp` | `tools/vgm-builder/mesh_gen.hpp` | 原样 vendor（仅加声明头） | 有 | 有 | 同上 |
| `tools/vgm-offline/vgm-meta.mjs` | `tools/vgm-meta.mjs` | 原样 vendor（仅加声明头） | 有 | 有 | 同上 |
| `tools/vgm-offline/compress-textures.py` | `tools/compress-textures.py` | 改写（跨文件系统临时目录适配） | 有 | 有 | 同上 |
| `tools/vgm-offline/pack-static-min.mjs` | `tools/pack-static.mjs` | 改写（最小子集离线打包 CLI） | 有 | 有 | 同上 |
| `packages/webgpu/test/fixtures/vm/cull_select.wgsl` | `src/engine/shaders/cull_select.wgsl` | 原文测试 fixture（仅加声明头） | 有 | 有 | 同上（未在运行时加载） |
| `packages/webgpu/test/fixtures/vm/hiz_build.wgsl` | `src/engine/shaders/hiz_build.wgsl` | 原文测试 fixture（仅加声明头） | 有 | 有 | 同上（未在运行时加载） |

审计核对方法（本地参考副本 `563e2b04`，不随仓库分发）：8 个原样 vendor/fixture 文件去掉声明头后与上游文件逐行完全一致；另有 `.gitattributes`/换行保持。改写文件 `compress-textures.py`、`pack-static-min.mjs` 的改动范围已在 `THIRD_PARTY_NOTICES.md` 逐条说明。

> **与 #1052 计划清单的差异（据实记录）**：
> 1. #1052 计划把 R1–R5 的落点写作 `packages/virtual-mesh/tools/vgm-builder/`；#1053 实际落在仓库级 `tools/vgm-builder/`、`tools/vgm-offline/`（非 npm 包、不参与运行时构建，已在 `scripts/check-duplicate-implementations.mjs` 的 `ALLOWED_ROOT_DIRS` 登记理由）。实际路径以本表与 `THIRD_PARTY_NOTICES.md` 为准。
> 2. #1052 把 `src/engine/shaders/cull_select.wgsl`、`hiz_build.wgsl`（W9/W11）归为“参考/重写、未复制代码”；#1054 实际将这两份 WGSL **原文**作为 `wgsl_reflect` 反射对照 fixture 入库（仅加声明头），因此按 Apache-2.0 复用处理并已登记（本文件与 `THIRD_PARTY_NOTICES.md` 均按实际登记；与 W9/W11 的未来 #1055/#1061 TSL 重写互不影响）。
> 3. #1052 复用清单中 R7–R11（`src/engine/vgm-format.ts`、`meshlet-decoder.ts`、`vgs-codec.ts`、`static-range-source.ts`、`tools/static-server.mjs`）**尚未入库**（分别归 #1055 / M2 #1059）；本任务不提前登记、不虚构已复制，待实际复用落地时按同一流程补声明、登记与脚本清单。

### 3.2 本仓原创/独立编写（MIT，不属于第三方复用）

- **#1053**：`tools/vgm-offline/build-vgm-builder.sh`、`build-asset.sh`、`setup-wsl-deps.sh`、`verify-vgm.mjs`、`verify-pack.mjs`、`make-test-textures.py`、`docs/virtual-mesh-offline-pipeline.md`。
- **#1054**：`packages/webgpu/src/data/DispatchIndirect.ts`、`packages/webgpu/src/data/ComputeObject.ts`（新增 `workgroupsIndirect?`）、`packages/webgpu/src/internal/runComputeObject.ts`（新增间接 dispatch 分支）、`packages/webgpu/src/caches/WGPUTimestampQuery.ts`（时间戳回读用 `noMutationCount` 包裹）、`packages/webgpu/src/index.ts`（导出 `DispatchIndirect`）、`packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/`（`index.html`、`index.ts`、`shaders.tsl.ts`、`verify-spike.mjs`）、`packages/webgpu/test/virtualMeshCapabilitySpike.spec.ts`、`docs/virtual-mesh-webgpu-spike.md`。仅借鉴上游公开架构约束与机制（每 bind group ≤8 storage、`firstInstance = 0`、间接 dispatch/draw 参数布局、`timestamp-query` 可选等），**未复制**上游源码或着色器文本；详见 `THIRD_PARTY_NOTICES.md`。
- **#1057**：`scripts/check-license-compliance.mjs`、`docs/virtual-mesh-compliance.md`、`THIRD_PARTY_NOTICES.md`、`LICENSE-APACHE-2.0` 副本（上游原件）。

## 4. Apache-2.0 §4 义务履行对照

| Apache-2.0 条款 | 要求 | 本仓落地 | 证据 |
|---|---|---|---|
| §4(a) | 向接收者提供许可证副本 | 根 `LICENSE-APACHE-2.0` 为上游 `LICENSE` 逐字节副本（11,357 B） | sha256 一致；`node scripts/check-license-compliance.mjs` |
| §4(b) | 修改过的文件带显著变更声明 | 10 个复用/改写/原文 fixture 文件头均有来源 URL、commit、修改日期、`THIRD_PARTY_NOTICES.md` 指针 | 脚本逐文件校验；缺少列表为空 |
| §4(c) | 保留源码形式的版权/专利/商标/署名声明 | 上游源码无版权头/SPDX、无 NOTICE；该事实已在 `THIRD_PARTY_NOTICES.md` 记录，来源署名保留为 `ericflo/webgpu-virtual-mesh` contributors | `THIRD_PARTY_NOTICES.md` §webgpu-virtual-mesh |
| §4(d) | 若上游有 NOTICE 文件则附可读副本 | 上游无 `NOTICE` 文件（实测根目录仅 `LICENSE`）；本仓 `THIRD_PARTY_NOTICES.md` 为自愿合规记录并列明该事实 | `THIRD_PARTY_NOTICES.md`；`docs/virtual-mesh-webgpu-spike.md` §8 |
| 命名/商标 | 不使用受保护引擎/产品名称 | VM 相关新增内容禁用词 0 命中；统一称「虚拟几何 / micro-LOD / cluster DAG」 | 脚本扫描 0 命中（范围见 §5） |

## 5. 商标与命名规避

- **禁用词口径**：沿用 VM `check:trademarks` 思路（受保护引擎/产品名称及其常见缩写，忽略大小写、按词边界匹配；具体正则写在 `scripts/check-license-compliance.mjs`，脚本内以字符串拼接构造，避免门禁源码自身出现连续词形）。
- **扫描范围**：`tools/`、`THIRD_PARTY_NOTICES.md`、`README.md`、`docs/README.md`、`docs/virtual-mesh-*.md`、`packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/`、`packages/webgpu/test/fixtures/vm/`、`packages/webgpu/test/virtualMeshCapabilitySpike.spec.ts`、`#1054` 涉及的 4 个 `@feng3d/webgpu` 源文件、`packages/feng3d/examples/src/`，以及未来可能出现的 `packages/virtual-mesh/`。
- **结果**：0 命中（命令输出见 `node scripts/check-license-compliance.mjs`）。
- **说明**：仓库既有 `packages/editor` 的视口导航方案文案包含同类产品名，属 master 上与本任务无关的既有内容，不在 VM 相关扫描范围内、本任务未改动。

## 6. 本地路径与入库资产

- **本地绝对路径**：VM 相关文件清理后 0 残留（脚本扫描 `D` 盘符绝对路径与 WSL 挂载路径模式；`compress-textures.py` 文件头与 `THIRD_PARTY_NOTICES.md` 中此前的本机挂载点示例已改为通用描述）。`docs/virtual-mesh-prototype.md` 中的 `<vm-ref>` 为“按需替换的环境占位符”，不是本地绝对路径。
- **大资产/二进制**：VM 相关目录无 `.vgm`/`.vgs`/贴图/可执行文件入库；`.gitignore` 已忽略 `tools/vgm-builder/vgm-builder`、`tools/vgm-builder/out/`、`tools/vgm-offline/out/`、`tools/vgm-offline/.cache/`。脚本检查 VM 相关目录无二进制扩展名文件且单文件 ≤ 512 KB（当前最大为 `tools/vgm-builder/cluster_dag.hpp`，128,926 B 文本源码）。
- **工具链依赖**：WSL/g++/Python/Pillow/npm 依赖均为独立安装的系统/运行时工具，不随本仓库再分发（见 `THIRD_PARTY_NOTICES.md`）。

## 7. feng3d MIT 许可与第三方素材

- **feng3d 自身 MIT**：[LICENSE](../LICENSE) 保持原文未改动（sha256 `fe1e2df99cbb11f3c5fb9adb89f840dbfb8485360f96b170ea02a751a2c960ae`；脚本冻结校验）。
- **包许可声明**：`@feng3d/webgpu` 的 `package.json` 仍声明 `"license": "MIT"`；本任务没有新增 npm 包（`packages/virtual-mesh/` 尚未创建，待 #1055/#1056 落地时按 AC-4 声明 license 并登记第三方代码）。`@feng3d/webgpu` 的发布 `files` 仅含 `src`/`lib`，VM 原文 fixture 位于 `test/`，不进入发布 tarball；`DispatchIndirect`/`ComputeObject` 等为原创 MIT 代码。
- **原型阶段发布边界**：仓库级 `LICENSE-APACHE-2.0` 与 `THIRD_PARTY_NOTICES.md` 随仓库分发；npm 发布包自动许可检查、全依赖许可清单与上游变更跟踪留 M2 **#1063/#1064**。
- **第三方素材 / CC0 credits**：**仓库内无第三方素材文件**。`make-test-textures.py` 生成的 3 张 `test_*.jpg` 为原创合成夹具（非第三方素材、不入库）。上游 demo 世界的 Poly Haven / ThreeDScans CC0 素材未被复用。另：#1053 的 `.vmesh2` 冒烟在本地下载并转换了 Poly Haven `coastal_cliff_01`（CC0 1.0，<https://polyhaven.com/a/coastal_cliff_01>），仅本地验证、**不随仓库分发**；如后续将 CC0 素材纳入示例/发布，须保留来源与署名。

## 8. 如何复检（干净 clone 可照做）

环境：Node 22（仓库 CI 口径）、git；可选 WSL/Linux 的 `sha256sum`（Windows 可用 `Get-FileHash -Algorithm SHA256`）。

```sh
# 0) 依赖（可选：运行 lint:ci / release:dry-run 时需要；npmmirror 镜像）
npm ci --registry=https://registry.npmmirror.com

# 1) 许可与合规门禁（不依赖 node_modules / 网络 / git；CI 经 prelint:ci 自动运行）
node scripts/check-license-compliance.mjs
#    期望：全部 PASS，末尾「许可合规检查：N 项判据，失败 0 项」「✅ #1057 许可与合规基础检查通过」

# 2) 许可证副本一致性（可对照上游 raw 或本地参考副本）
sha256sum LICENSE-APACHE-2.0
#    期望：c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4  LICENSE-APACHE-2.0（11,357 B）
git diff --exit-code master -- LICENSE   # 期望：无输出（feng3d MIT 未改动）

# 3) 修改声明覆盖（期望缺少声明的列表为空）
grep -rL "修改自 webgpu-virtual-mesh" \
  tools/vgm-builder/main.cpp tools/vgm-builder/cluster_dag.hpp tools/vgm-builder/meshlet_partition.hpp \
  tools/vgm-builder/vgm_format.hpp tools/vgm-builder/mesh_gen.hpp tools/vgm-offline/vgm-meta.mjs \
  tools/vgm-offline/compress-textures.py tools/vgm-offline/pack-static-min.mjs \
  packages/webgpu/test/fixtures/vm/cull_select.wgsl packages/webgpu/test/fixtures/vm/hiz_build.wgsl

# 4) 文档链接与仓库门禁
node scripts/check-docs-links.mjs
#    期望：坏链 0 条
npm run lint:ci            # 含 prelint:ci（含 check-license-compliance）+ eslint 零警告
npm run release:dry-run -- --force --no-build   # 期望：通过（原型阶段无新包；@feng3d/webgpu 仍为 MIT）

# 5) 完成 PR 合规自检清单（见 PR 正文）并核对 git diff --name-only 无无关文件
```

## 9. 与 webgpu-virtual-mesh 对照

### 9.1 合规现状差距表

| 项 | VM 现状（锁定 `563e2b04`） | Apache-2.0 §4 要求 | feng3d 侧补齐项 | 本任务证据 |
|---|---|---|---|---|
| 许可证副本 | 根 `LICENSE`（Apache-2.0，11,357 B） | §4(a) 随分发提供副本 | 根 `LICENSE-APACHE-2.0` 逐字节副本 | sha256 一致；脚本校验 |
| NOTICE / 署名 | 无 `NOTICE` 文件；源码/WGSL/C++ 无版权头；无 SPDX | §4(c)/§4(d) 保留既有声明，无则据实记录 | `THIRD_PARTY_NOTICES.md` 记录来源 URL、commit、contributors 署名、无 NOTICE/无版权头事实 | `THIRD_PARTY_NOTICES.md`；脚本要求字段检查 |
| 修改声明 | 无（上游未提供） | §4(b) 修改文件带显著变更声明 | 10 个复用/改写/原文 fixture 文件头统一模板（URL + commit + 日期 + NOTICES 指针） | 脚本逐文件校验 |
| 商标自检 | `package.json` 的 `check:trademarks` 脚本 | 降低命名误导风险 | `scripts/check-license-compliance.mjs` 覆盖 VM 相关源码/着色器/文档/示例/注释，接 `prelint:ci` | 0 命中输出 |
| 第三方素材 | 5 个 demo 世界含 Poly Haven / ThreeDScans CC0 素材 | 保留 CC0 credits | 未复用/未入库；本地冒烟所用的 Poly Haven `coastal_cliff_01` 已登记 CC0 credit 与“不随仓库分发”说明 | `THIRD_PARTY_NOTICES.md`；本文件 §7 |
| 发布侧 | `private: true`，无 npm 发布/无 release | 原型阶段仅需仓库内声明与检查 | 原型阶段只做仓库内声明与检查；`@feng3d/webgpu` 仍 MIT、fixture 不进发布包 | 脚本；`npm run release:dry-run -- --force --no-build` |

### 9.2 M1 已做对照 vs 留到 M2

- **M1 已做**：VM 合规现状（LICENSE/无 NOTICE/无版权头/`check:trademarks`）逐项差距表；商标口径对比与 0 命中证据；仓库内声明/修改头/检查门禁落地；发布侧现状记录。
- **留到 M2（映射 #1063/#1064）**：npm 发布包自动许可检查与发布流程集成、全依赖许可清单化与发布前合规审计、上游 VM 许可/commit 变更跟踪流程。

## 10. 审计发现的缺口与修复记录（#1057）

1. **缺少可重复的许可/商标检查门禁**：此前仅有文档与 PR 正文口头 grep，未接入仓库门禁。→ 新增 `scripts/check-license-compliance.mjs`（许可证副本 sha256/大小、MIT 未改动、NOTICES 必备字段与逐文件登记/无重复、10 个文件头修改声明、商标禁用词 0 命中、本地路径 0 残留、无二进制/大资产、包许可声明、扫描量自证），并挂 `prelint:ci`（随 `npm run lint:ci` 进 CI）。
2. **`THIRD_PARTY_NOTICES.md` 归属清单不完全**：#1054 的本仓原创/既有文件原创修改（`ComputeObject.ts`、`WGPUTimestampQuery.ts`、`index.ts`、测试与 spike 文件）未在“仅借鉴思路”段落逐一列出，容易被误读为未说明归属。→ 新增“本仓原创/独立编写（#1054，MIT，未复制上游代码）”表，并在 #1053 原创列表中补本任务文档/脚本；修正 `### 商标与命名` 误挂在“工具链依赖”下的层级错误；新增“合规审计与复检（#1057）”小节。
3. **CC0 素材说明不够准确**：`THIRD_PARTY_NOTICES.md` 原表述“上游 demo 世界的 Poly Haven / ThreeDScans CC0 素材未被复用，因此 #1053 不引入额外素材 credits”，但 #1053 确实在本地冒烟中下载使用了 Poly Haven `coastal_cliff_01`（未入库）。→ 明确区分“上游 demo 素材未复用 / 仓库无第三方素材文件 / 本地冒烟素材 CC0 1.0 已登记来源且不随仓库分发”。
4. **本地挂载路径字样残留**：`tools/vgm-offline/compress-textures.py` 文件头与 `THIRD_PARTY_NOTICES.md` 的描述含本机挂载点示例。→ 改为通用“系统临时目录与仓库目录位于不同挂载点”描述；脚本检查本地绝对路径 0 残留。`docs/virtual-mesh-prototype.md` 仅保留 `<vm-ref>` 环境占位符。
5. **文档口径偏差**：`docs/virtual-mesh-offline-pipeline.md` 称映射表位于“`THIRD_PARTY_NOTICES.md` 第 1 节”，但 NOTICES 未编号；`docs/virtual-mesh-prototype.md` §5 仍写“许可与合规计划（#1057）/当前以 Draft PR 供评审…只提交文档”，`docs/README.md` 索引标注“许可计划（计划态）”。→ 统一更新为已落地状态并链接本文件，修正引用措辞。
6. **#1052 计划与实际复用差异未显式记录**：实际落点 `tools/` vs 计划 `packages/virtual-mesh/tools/`；#1054 将 W9/W11 两份 WGSL 原文作为测试 fixture 入库并已按复用登记。→ 在本文件 §3.1 据实记录，避免审计时把计划态当成实际状态。

## 11. 风险、已知限制与遗留（映射 M2）

- **M1 原型阶段不做 npm 发布自动许可检查**（发布包自动附带 NOTICE/LICENSE、依赖许可审计、上游许可变更跟踪）→ M2 **#1063**、**#1064**。
- **R7–R11 计划复用尚未入库**：若 #1055/#1056/M2 #1059 实际复用 VM 运行时 TS/流式文件，需同步补文件头声明、`THIRD_PARTY_NOTICES.md` 登记与 `scripts/check-license-compliance.mjs` 的 `REUSED_FILES` 清单（门禁会在文件头/登记缺失时变红）。
- **单元测试与边缘情况**：本任务仅新增 1 个纯 Node 检查脚本（自带逐项 PASS/FAIL 与扫描量自证），未新增完整单测/边缘覆盖 → M2 **#1065**（不阻塞 M1 验收）。
- **仓库既有非 VM 内容**：`packages/editor` 导航方案文案含同类产品名，属既有内容、本任务未改动；若未来需要全仓范围商标检查，须单独评估既有内容迁移策略。
- **审计为仓库内静态审计**：上游文件逐行比对基于本地参考副本（`563e2b04`），干净 clone 的自动门禁通过固定 sha256 冻结副本与文件头/登记校验来防漂移，不依赖本地副本存在。

---

## 12. #1060 Phase C 合规补充（2026-12-17）

- 本批未新增复用文件/第三方源码/素材/二进制入库；`THIRD_PARTY_NOTICES.md` 与 `REUSED_FILES` 无需变更（`check-license-compliance.mjs` 继续通过）。
- AVIF 评估为**可选外部工具链**：本地评估临时安装 `@jsquash/avif@2.1.1`（Apache-2.0，libavif 1.0.1 WASM）到 `tmp/`（gitignored，不入库、不写入 `package.json`/`package-lock`、不随包发布）；`tools/vgm-offline/avif-interop.mjs` 也支持系统 `avifenc/avifdec`；仓库内不包含任何 AVIF 编解码器二进制。
- 1K/2K 程序化 PBR 贴图与 GPU 验收截图/临时资产只写 `tmp/` 或 `pr-screenshots` 分支，不入源码仓；1K 世界包基准的 1K VTC1 资产同样来自程序化生成、仅本地临时写盘。
