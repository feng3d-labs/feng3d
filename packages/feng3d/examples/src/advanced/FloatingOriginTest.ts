import { getEyeRelativeEnabled, logic, reactive, setEyeRelativeEnabled, ticker, type Object3D, type View } from 'feng3d';
import { WebGPU } from '@feng3d/webgpu';

/**
 * Floating Origin / 眼相对（eye-relative）大坐标示例（issue #99 阶段 2）。
 *
 * ## 看什么
 *
 * 场景整体摆在 `1e6` / `1e7` 米量级的世界坐标上，相机贴着这排高密度栅栏缓慢横移。
 * 关闭眼相对时，GPU 上传的 `mat4x4<f32>` 平移量就是世界坐标本身：`1e7` 处 f32 间隔为
 * **1 米**，所以相机小幅移动会被量化成整米跳跃——画面看起来一顿一顿，栅栏间距也会
 * 被压成不规则的样子。打开眼相对后上传的是「物体到相机的距离」（约 10 米），f32 间隔
 * 回到 `1e-6` 量级，横移恢复平滑。
 *
 * ## 为什么不是把顶点直接写成世界坐标
 *
 * 眼相对解决的是**上传边界**的精度：模型矩阵平移减去相机世界位置后，参与 f32 运算的
 * 平移量变小。如果顶点缓冲区里本身就是 `1e7` 的世界坐标，顶点在**写入缓冲**时就已经
 * 被量化了，眼相对救不回来。所以这里每个栅栏都是「小尺寸局部几何 + 大坐标模型矩阵」。
 *
 * ## 自动演示与可复现抓帧
 *
 * 页面默认自动横移。做开关前后截图对比时，把 `window.__floatingOrigin.setAuto(false)`、
 * 再用 `setSweep(...)` 指定相机相对偏移，`frames()` 增到预期后再截图即可获得确定帧
 * （配套脚本见仓库根 `scripts/verify-floating-origin.mjs`）。
 */

/** 可选的世界坐标量级（米） */
const WORLD_SCALES = [1e6, 1e7] as const;

/** 每行的栅栏数量与间距（米）：间距 0.5 米，在 1e7 处会被 f32 的 1 米间隔压成不规则间距 */
const COLUMNS = 33;
const COLUMN_SPACING = 0.5;
/** 深度方向的行数与行距（米） */
const ROWS = 3;
const ROW_SPACING = 3;

/** 相机相对场景中心的固定偏移（局部坐标，米） */
const CAMERA_LOCAL = { x: 0, y: 1.2, z: 14 };

interface WritablePosition
{
    x: number;
    y: number;
    z: number;
}

/** 一个跟着「世界坐标量级」整体平移的锚点 */
interface Anchor
{
    /** 物体本地位移之外、需要随量级重算的世界坐标 */
    readonly position: WritablePosition;
    /** 相对场景中心的局部坐标 */
    readonly local: { readonly x: number; readonly y: number; readonly z: number };
}

const webgpuCanvas = document.getElementById('webgpu') as HTMLCanvasElement;
const webgpu = await new WebGPU().init();

// ---- HUD ----
const hud = document.getElementById('hud') as HTMLDivElement;
const toggleButton = document.getElementById('toggleEyeRelative') as HTMLButtonElement;
const scaleButtons = [1e6, 1e7].map((scale) => document.getElementById(`scale-${scale}`) as HTMLButtonElement);
const enabledLabel = document.getElementById('state-enabled') as HTMLSpanElement;
const magnitudeLabel = document.getElementById('state-magnitude') as HTMLSpanElement;
const sweepLabel = document.getElementById('state-sweep') as HTMLSpanElement;

// ---- 场景数据（位置对象保留引用，量级切换时原地改写） ----
let worldScale: number = WORLD_SCALES[1];
let autoSweep = true;
let sweep = 0;
let frameCount = 0;

/** 相机位移（View 持有这个字面量，后续用 reactive 原地写） */
const cameraPosition: WritablePosition = {
    x: worldScale + CAMERA_LOCAL.x,
    y: CAMERA_LOCAL.y,
    z: CAMERA_LOCAL.z,
};

const anchors: Anchor[] = [];

function anchored(localX: number, localY: number, localZ: number, components: Object3D['components']): Object3D
{
    const position = { x: worldScale + localX, y: localY, z: localZ };

    anchors.push({ position, local: { x: localX, y: localY, z: localZ } });

    return {
        __type__: 'Object3D',
        position,
        components,
    };
}

// 共用几何 / 材质：栅栏、十字标、地面
const rodGeometry = { __type__: 'CubeGeometry' as const, width: 0.09, height: 2.4, depth: 0.09 };
const rodMaterial = {
    __type__: 'ColorMaterial' as const,
    uniforms: { u_diffuseInput: { __type__: 'Color4' as const, r: 0.75, g: 0.86, b: 1, a: 1 } },
};
const crossMaterial = {
    __type__: 'ColorMaterial' as const,
    uniforms: { u_diffuseInput: { __type__: 'Color4' as const, r: 1, g: 0.25, b: 0.2, a: 1 } },
};
const groundMaterial = {
    __type__: 'ColorMaterial' as const,
    uniforms: { u_diffuseInput: { __type__: 'Color4' as const, r: 0.12, g: 0.14, b: 0.2, a: 1 } },
};

const children: Object3D[] = [];

// 相机（视线朝 -Z）
children.push({
    __type__: 'Object3D',
    name: 'Main Camera',
    position: cameraPosition,
    components: [{ __type__: 'PerspectiveCamera', fov: 55, near: 0.3, far: 5000 }],
});

// 高密度栅栏：ROWS 行 × COLUMNS 列，每根都是细长立方体
for (let row = 0; row < ROWS; row++)
{
    const localZ = -row * ROW_SPACING;

    for (let column = 0; column < COLUMNS; column++)
    {
        const localX = (column - (COLUMNS - 1) / 2) * COLUMN_SPACING;

        children.push(anchored(localX, 0.3, localZ, [{
            __type__: 'MeshRenderer',
            geometry: rodGeometry,
            material: rodMaterial,
        }]));
    }
}

// 中心十字标（横竖两根细长立方体，略微靠近相机，避免与栅栏共面）
children.push(anchored(0, 0.9, 0.4, [{
    __type__: 'MeshRenderer',
    geometry: { __type__: 'CubeGeometry', width: 4.5, height: 0.12, depth: 0.12 },
    material: crossMaterial,
}]));
children.push(anchored(0, 0.9, 0.4, [{
    __type__: 'MeshRenderer',
    geometry: { __type__: 'CubeGeometry', width: 0.12, height: 4.5, depth: 0.12 },
    material: crossMaterial,
}]));

// 地面：给横移一个参照
children.push(anchored(0, -1.25, -3, [{
    __type__: 'MeshRenderer',
    geometry: { __type__: 'PlaneGeometry', width: 60, height: 40, segmentsW: 1, segmentsH: 1 },
    material: groundMaterial,
}]));

const view: View = {
    __type__: 'View',
    canvas: webgpuCanvas,
    root: {
        __type__: 'Object3D',
        name: 'Untitled',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: 0.02, g: 0.03, b: 0.05, a: 1 },
        }],
        children,
    },
};
const viewLogic = logic(view);

// ---- 状态与 HUD 刷新 ----

/** 相机世界位置写回（世界坐标量级 + 相对偏移） */
function applyCamera(): void
{
    reactive(cameraPosition).x = worldScale + sweep;

    if (magnitudeLabel) magnitudeLabel.textContent = `${worldScale.toExponential(0)} m`;
    if (sweepLabel) sweepLabel.textContent = `${sweep.toFixed(2)} m`;
}

/** 切换世界坐标量级：所有物体的世界坐标整体平移过去（局部几何与相对布局不变） */
function applyScale(scale: number): void
{
    worldScale = scale;
    for (const anchor of anchors)
    {
        reactive(anchor.position).x = scale + anchor.local.x;
        reactive(anchor.position).y = anchor.local.y;
        reactive(anchor.position).z = anchor.local.z;
    }
    applyCamera();
    refreshHud();
}

function refreshHud(): void
{
    if (enabledLabel) enabledLabel.textContent = getEyeRelativeEnabled() ? '开启' : '关闭';
    if (hud) hud.dataset.enabled = String(getEyeRelativeEnabled());
    if (toggleButton) toggleButton.textContent = getEyeRelativeEnabled() ? '关闭 eye-relative' : '开启 eye-relative';
    for (const button of scaleButtons)
    {
        const scale = Number(button.id.replace('scale-', ''));
        button.disabled = scale === worldScale;
    }
}

function toggleEyeRelative(): void
{
    setEyeRelativeEnabled(!getEyeRelativeEnabled());
    refreshHud();
}

toggleButton?.addEventListener('click', toggleEyeRelative);
for (const button of scaleButtons)
{
    button.addEventListener('click', () =>
    {
        applyScale(Number(button.id.replace('scale-', '')));
    });
}

// ---- 可复现抓帧接口（供 scripts/verify-floating-origin.mjs 使用） ----
interface FloatingOriginDebugApi
{
    /** 开关眼相对上传 */
    setEnabled(enabled: boolean): void;
    /** 切换世界坐标量级（1e6 / 1e7） */
    setScale(scale: number): void;
    /** 设置相机相对场景中心的横移（米），同时关闭自动演示 */
    setSweep(value: number): void;
    /** 开关自动横移演示 */
    setAuto(enabled: boolean): void;
    /** 开关 HUD（纯画面对比时关掉，避免状态文字混进像素统计） */
    setHudVisible(visible: boolean): void;
    /** 已提交帧数（脚本据此等待确定帧） */
    frames(): number;
    /** 当前状态快照 */
    state(): { enabled: boolean; scale: number; sweep: number; cameraX: number; frames: number };
}

declare global
{
    interface Window
    {
        __floatingOrigin?: FloatingOriginDebugApi;
    }
}

window.__floatingOrigin = {
    setEnabled(enabled: boolean): void
    {
        setEyeRelativeEnabled(enabled);
        refreshHud();
    },
    setScale(scale: number): void
    {
        applyScale(scale);
    },
    setSweep(value: number): void
    {
        autoSweep = false;
        sweep = value;
        applyCamera();
    },
    setAuto(enabled: boolean): void
    {
        autoSweep = enabled;
    },
    setHudVisible(visible: boolean): void
    {
        if (hud) hud.style.display = visible ? '' : 'none';
    },
    frames(): number
    {
        return frameCount;
    },
    state()
    {
        return {
            enabled: getEyeRelativeEnabled(),
            scale: worldScale,
            sweep,
            cameraX: worldScale + sweep,
            frames: frameCount,
        };
    },
};

// ---- 每帧：先推进横移，再提交渲染 ----
ticker.onframe(() =>
{
    if (autoSweep)
    {
        const phase = performance.now() / 2600;
        sweep = Math.sin(phase * Math.PI * 2) * 2.5;
        applyCamera();
    }
    frameCount++;
});
ticker.onframe(() => { webgpu.submit(viewLogic.submit); });

// 首帧前刷新一次 HUD（默认关闭眼相对，与引擎缺省一致）
refreshHud();
