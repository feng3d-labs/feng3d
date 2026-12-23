# @feng3d/webgl

## Restored prerequisite (item204, authorized for item213)

- Restored from the published npm tarball `@feng3d/webgl@0.1.0` (MIT, 69 TS source files) into `packages/webgl`; source-published like other workspace packages (`main`/`types` -> `src/index.ts`).
- Runtime deps: `@feng3d/render-api@0.1.0`, `@feng3d/reactivity`, `@feng3d/watcher`.
- Data-driven WebGL renderer sharing `Submit` / `RenderObject` / `RenderPipeline` with `@feng3d/webgpu`; `WebGL` includes `destroy()` per-context cleanup.
- In `feng3d`, `RenderBackend` (exported from `feng3d`) provides WebGL-first rendering and live no-reload switching: `new RenderBackend({ view, canvas, preference: 'auto' }).init()`, then `backend.submit(viewLogic.submit)` each frame and `backend.switchTo('webgl' | 'webgpu' | 'auto')`; switching creates a new canvas/context, renders the first frame off-screen, swaps display and destroys the old backend while preserving the same scene/camera/selection objects.

## Unified TSL GLSL pipeline (WebGL2 + WebGL1 capability subset, opt-in)

- `RenderPipeline` stages may carry `wgsl` (WebGPU), `glsl` (GLSL ES 3.00), `glsl1` (GLSL ES 1.00 capability subset), `glslLegacy` (hand-written ES 3.00 fallback) plus optional `tslLayout` / `tslDegradations` from `@feng3d/tsl`'s `compileTslShaderSet`.
- **Default GLSL source is `'legacy'` (opt-in safety)**: only `setMaterialGlslSource('tsl')` / `RenderBackend({ glslSource: 'tsl' })` / `?glslSource=tsl` enables TSL-generated GLSL; `setMaterialGlslSource('legacy')` switches back for rollback/validation.
- WebGL2 with TSL enabled: prefer TSL-generated `glsl`; if compile/link fails, explicitly `console.warn` and fall back to `glslLegacy`; both failing throws with both error logs. WebGL1: use `glsl1` only (missing `glsl1` — including default legacy mode since hand-written GLSL is ES 3.00 only — is an explicit error, never silently compiled).
- Capability flags via `detectWebGLCapabilities(gl)` / `WebGL.capabilities` (`webglVersion`, `glslVersion`, `uniformBuffers`, `uintTypes`, `textureArrays`, `texture3D`, `integerSamplers`, `comparisonSamplers`, `shadowMap`, `pointSpotLights`, `envMap`, `pbr`, `compute`, ...).
- WebGL1 support layer: plain struct uniforms (path-based binding resolution from `instance.member`, component-accurate upload of Color4/Vector3/Vector2/Matrix4x4/arrays), `attribute`/`varying` (with `v_` prefix avoiding flat-namespace collisions), `texture2D`/`textureCube`, `gl_FragColor`; explicitly unsupported and rejected: `uint`/`uvec`, UBO, explicit attribute locations, interpolation qualifiers, `sampler2DArray`/`sampler3D`/integer/comparison samplers, `textureLod/Grad/Offset/Size/Dimensions`, `texelFetch`, derivatives, `gl_VertexID`/`gl_InstanceID`, `switch`, `forU32_`, pipeline overrides, compute/storage/atomics/barriers/storage textures/indirect.
- WebGL2 also explicitly rejects WebGPU-only features (compute, storage buffers, atomics, barriers, storage textures, indirect draw, pipeline overrides).
- WebGL1 skips depth-only (shadow) passes with an explicit warning; WebGL2 (TSL opt-in) supports TSL shadow pass and sampler2DShadow with WebGL depth/UV conversion.
- StandardMaterial with TSL opt-in: WebGL2 full TSL GLSL (directional/point/spot lights, shadow map comparison, env cubemap, 2D textures, PBR metallic-roughness, fog, alpha test); WebGL1 subset (directional + ambient + emissive + fog + 2D textures + simplified PBR direct lighting) and explicitly lists `['shadowMap','pointLights','spotLights','envMap']` as WebGL1 degradations. Color/Segment/Point use TSL GLSL when enabled; legacy hand-written GLSL remains available via default `'legacy'` / `setMaterialGlslSource('legacy')`.
- Full audit / capability matrix / limitations: [docs/TSL_GLSL_UNIFICATION.md](../../docs/TSL_GLSL_UNIFICATION.md).

---

feng3d引擎的WebGL渲染器，可以让用户无需直接接触WebGL的API，只需提供渲染所需数据，组织好渲染数据结构便可渲染，并且支持动态修改数据从而实现动态渲染。

## 示例

[@feng3d/webgl示例](https://feng3d.com/webgl/)

这里实现完整的 [webgl1](https://mdn.github.io/dom-examples/webgl-examples/tutorial/sample1/) [webgl2](https://github.com/WebGLSamples/WebGL2Samples.git) 官方示例(https://github.com/webgpu/webgpu-samples)。

## 安装
```
npm i @feng3d/webgl
```

## 如何使用

```typescript
import { ISubmit } from "@feng3d/render-api";
import { WebGL } from "@feng3d/webgl";

const init = async (canvas: HTMLCanvasElement) =>
{
    const devicePixelRatio = window.devicePixelRatio || 1;
    canvas.width = canvas.clientWidth * devicePixelRatio;
    canvas.height = canvas.clientHeight * devicePixelRatio;

    const webgl = new WebGL({ canvasId: "glcanvas", contextId: "webgl" }); // 初始化WebGL

    const submit: ISubmit = { // 一次GPU提交
        commandEncoders: [ // 命令编码列表
            {
                passEncoders: [ // 通道编码列表
                    { // 渲染通道
                        descriptor: { // 渲染通道描述
                            colorAttachments: [{ // 颜色附件
                                clearValue: [0.0, 0.0, 0.0, 1.0], // 渲染前填充颜色
                            }],
                        },
                        renderObjects: [{ // 渲染对象
                            pipeline: { // 渲染管线
                                vertex: { // 顶点着色器
                                    code: `
                                    attribute vec4 position;

                                    void main() {
                                        gl_Position = position;
                                    }
                                    ` },
                                fragment: { // 片段着色器
                                    code: `
                                    precision highp float;
                                    uniform vec4 color;
                                    void main() {
                                        gl_FragColor = color;
                                        // gl_FragColor = vec4(1.0, 0.0, 0.0, 1.0);
                                    }
                                    ` },
                            },
                            vertices: {
                                position: { data: new Float32Array([0.0, 0.5, -0.5, -0.5, 0.5, -0.5]), format: "float32x2" }, // 顶点坐标数据
                            },
                            indices: new Uint16Array([0, 1, 2]), // 顶点索引数据
                            uniforms: { color: [1, 0, 0, 1] }, // Uniform 颜色值。
                            drawIndexed: { indexCount: 3 }, // 绘制命令
                        }]
                    },
                ]
            }
        ],
    };

    webgl.submit(submit); // 提交GPU执行
};

let webglCanvas = document.querySelector("#glcanvas") as HTMLCanvasElement;
if (!webglCanvas)
{
    webglCanvas = document.createElement("canvas");
    webglCanvas.id = "webgpu";
    webglCanvas.style.width = "400px";
    webglCanvas.style.height = "300px";
    document.body.appendChild(webglCanvas);
}
init(webglCanvas);
```

## 不再支持内容
1. 为了兼容WebGPU，GLSL着色器中数据结构不再支持纹理。
    如下GLSL着色器中struct中包含sampler2D
    ```
    struct Material
    {
        sampler2D diffuse[2];
    };

    uniform Material material;
    ```
    需要修改为
    ```
    uniform sampler2D materialDiffuse0;
    uniform sampler2D materialDiffuse1;
    ```
