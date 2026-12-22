# @feng3d/tsl

TypeScript 着色器语言（单源生成 WGSL / GLSL）。

## 多目标生成（WebGPU / WebGL2 / WebGL1）

```ts
import { compileTslShaderSet, getGlslCapabilities } from '@feng3d/tsl';

const set = compileTslShaderSet(() => buildVertexAndFragment(), {
    includeGlsl1: true,
    // 可选：按 WebGL 能力子集单独构建 GLSL ES 1.00 变体
    // buildGlsl1: () => buildWebGL1VertexAndFragment(),
    // webgl1Degradations: ['shadowMap'],
});
// set.wgsl        → WebGPU WGSL
// set.glsl.es3    → GLSL ES 3.00（WebGL2，UBO / layout(location) / out/in / texture()）
// set.glsl.es1    → GLSL ES 1.00 能力子集（WebGL1，普通 struct uniform / attribute / varying / gl_FragColor / texture2D|textureCube）
// set.layout      → 统一渲染描述（attributes / uniforms / samplers / varyings / builtins / fragmentOutputs）
// set.errors      → 各 GLSL 目标不支持项（显式记录，不静默）
// set.degradations.webgl1 → WebGL1 子集显式降级项
```

- `getGlslCapabilities(1 | 2)` 返回 WebGL1/WebGL2 的显式能力表；不支持的能力由 `requireGlslSupport` / `rejectGlslFeature` 抛出 `GlslUnsupportedError`。
- WebGL1 不支持：`uint/uvec`、`forU32_`、`switch_`、UBO、显式 attribute location、插值限定符、`sampler2DArray`/`sampler3D`/整数/比较/深度采样器、`textureLod/Grad/Offset/Size/Dimensions`、`texelFetch*`、导数、`gl_VertexID/gl_InstanceID`、多片元输出。
- 任何 GLSL 目标都不支持 WebGPU 专属能力：compute、storage buffer、atomics、barrier、storage texture、indirect、pipeline `override`。
- GLSL 侧 varying 统一使用 `v_` 前缀（避免 GLSL 扁平命名空间与局部变量/uniform 冲突）；默认片元输出名为 `fragColor`（WebGL1 使用 `gl_FragColor`）。
- 完整能力矩阵、审计报告与后端接入说明见 [docs/TSL_GLSL_UNIFICATION.md](../../docs/TSL_GLSL_UNIFICATION.md)。
