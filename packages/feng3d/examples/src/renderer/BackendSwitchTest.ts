/**
 * WebGL / WebGPU 同一场景免刷新实时切换示例。
 *
 * - 默认 `auto` 优先 WebGL 通用路径（手机浏览器 / Android WebView / LAN HTTP 非安全上下文 / 无 WebGPU 均可渲染完整 3D）；
 * - WebGPU 仅在安全上下文 + navigator.gpu + adapter/device 初始化成功且首帧就绪时启用，失败自动回退 WebGL 并显示原因；
 * - 切换时由 RenderBackend 新建 canvas/context 并在首帧就绪后替换显示，保留同一个 view / 场景对象 / 相机 / 几何 / 材质 / UniformBlock 数据；
 * - 徽标如实显示 `feng3d · WebGL` / `feng3d · WebGPU`；按钮提供 自动 / WebGL / WebGPU 选择。
 */
import { getMaterialGlslSource, logic, reactive, ticker, type Color4, type CustomGeometry, type Object3D, type View } from 'feng3d';
import { RenderBackend, type RenderBackendStatus } from 'feng3d';

function color4(r: number, g: number, b: number, a = 1): Color4
{
    return { __type__: 'Color4', r, g, b, a };
}

function obj(name: string, pos?: number[], rot?: number[], comps?: unknown[], children?: Object3D[]): Object3D
{
    const o: Record<string, unknown> = { __type__: 'Object3D', name };
    if (pos) o.position = { x: pos[0], y: pos[1], z: pos[2] };
    if (rot) o.rotation = { x: rot[0], y: rot[1], z: rot[2] };
    if (comps) o.components = comps;
    if (children) o.children = children;
    return o as unknown as Object3D;
}

function seg(a: number[], b: number[], ca: Color4, cb?: Color4): unknown
{
    return {
        start: { x: a[0], y: a[1], z: a[2] },
        end: { x: b[0], y: b[1], z: b[2] },
        startColor: ca,
        endColor: cb ?? ca,
    };
}

// ---- 场景数据：同一份 view 在 WebGL / WebGPU 之间切换时完全复用 ----
const triGeometry: CustomGeometry = { __type__: 'CustomGeometry' };
const r_tri = reactive(triGeometry) as unknown as {
    positions: number[]; normals: number[]; colors: number[]; indices: number[];
};
r_tri.positions = [-1.6, -0.5, 0, -0.6, -0.5, 0, -1.1, 0.5, 0];
r_tri.normals = [0, 0, 1, 0, 0, 1, 0, 0, 1];
r_tri.colors = [1, 0.2, 0.2, 1, 0.2, 1, 0.2, 1, 0.2, 0.4, 1, 1];
r_tri.indices = [0, 1, 2];

const segmentsGeometry = {
    __type__: 'SegmentGeometry',
    segments: [
        seg([-2, -1.2, 0], [2, -1.2, 0], color4(0.35, 0.68, 1, 0.95)),
        seg([-2, -1.2, 0], [-2, 1.2, 0], color4(1, 0.35, 0.35, 0.95)),
        seg([0, -1.2, 0], [0, 1.2, 0], color4(0.35, 0.92, 0.55, 0.95)),
        seg([-2, 1.2, 0], [2, 1.2, 0], color4(0.9, 0.8, 0.3, 0.8)),
    ],
};

const pointsGeometry = {
    __type__: 'PointGeometry',
    points: Array.from({ length: 24 }, (_, i) => ({
        position: { x: -1.8 + (i % 8) * 0.5, y: 1.45 + Math.floor(i / 8) * 0.18, z: 0 },
        color: color4(0.9, 0.75, 0.2, 1),
    })),
};

const canvas = document.getElementById('webgpu') as HTMLCanvasElement;
const stage = document.getElementById('stage') as HTMLDivElement;
const badgeEl = document.getElementById('backend-badge') as HTMLSpanElement;
const reasonEl = document.getElementById('backend-reason') as HTMLSpanElement;
const capabilityEl = document.getElementById('backend-capability') as HTMLSpanElement;
const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-pref]'));

// URL 参数（用于验收不同能力层 / 回退路径）：
// - ?webglVersion=1|2|auto
// - ?glslSource=tsl|legacy（缺省 legacy；仅显式 tsl 才启用 TSL 生成的 GLSL）
const params = new URLSearchParams(location.search);
const glslSourceParam = params.get('glslSource');
const glslSource = glslSourceParam === 'tsl' || glslSourceParam === 'legacy' ? glslSourceParam : undefined;
const webglVersionParam = params.get('webglVersion');
const webglVersion = webglVersionParam === '1' ? 1 : webglVersionParam === '2' ? 2 : 'auto' as const;

const view: View = {
    __type__: 'View',
    canvas,
    root: {
        __type__: 'Object3D',
        name: 'root',
        components: [{ __type__: 'Scene', background: color4(0.04, 0.09, 0.15), ambientColor: color4(1, 1, 1, 0.6) }],
        children: [
            obj('MainCamera', [0, 0.2, 5.2], undefined, [{ __type__: 'PerspectiveCamera', fov: 45, aspect: 1.6, near: 0.05, far: 100 }]),
            obj('sun', undefined, [0.6, 0.5, 0], [{ __type__: 'DirectionalLight', intensity: 1.4, color: { __type__: 'Color3', r: 1, g: 1, b: 1 } }]),
            obj('tri', [0, 0, 0], undefined, [{ __type__: 'MeshRenderer', geometry: triGeometry, material: { __type__: 'ColorMaterial', uniforms: { u_diffuseInput: color4(1, 1, 1) } } }]),
            obj('litCube', [1.1, 0.2, 0], [0.35, 0.6, 0], [{
                __type__: 'MeshRenderer',
                geometry: { __type__: 'CubeGeometry' },
                material: {
                    __type__: 'StandardMaterial',
                    uniforms: { u_diffuse: color4(0.95, 0.55, 0.2), u_ambient: color4(1, 1, 1, 0.8), u_glossiness: 30, u_specular: color4(1, 1, 1) },
                },
            }]),
            obj('axes', [0, 0, 0], undefined, [{ __type__: 'MeshRenderer', geometry: segmentsGeometry, material: { __type__: 'SegmentMaterial' } }]),
            obj('points', [0, 0, 0], undefined, [{ __type__: 'MeshRenderer', geometry: pointsGeometry, material: { __type__: 'PointMaterial', uniforms: { u_PointSize: 6, u_color: color4(1, 1, 1) } } }]),
        ],
    } as unknown as Object3D,
};

const viewLogic = logic(view);

function updateStatus(st: RenderBackendStatus): void
{
    badgeEl.textContent = `feng3d · ${st.backend === 'webgl' ? 'WebGL' : 'WebGPU'}`;
    badgeEl.dataset.engine = st.backend;
    const reason = st.fallbackReason || st.webgpuReason || '';
    reasonEl.textContent = reason;
    reasonEl.title = reason;
    const caps = st.capabilities;
    if (caps)
    {
        capabilityEl.textContent = `${caps.backend} · ${caps.shadingLanguage} · glsl:${getMaterialGlslSource()}${caps.compute ? ' · compute' : ''}`;
        capabilityEl.title = `uniformBlocks=${caps.uniformBlocks} uint=${caps.uintTypes} shadow=${caps.shadowMap} pbr=${caps.pbr} pointSpot=${caps.pointSpotLights} envMap=${caps.envMap}`;
    }
    else
    {
        capabilityEl.textContent = '';
    }
    buttons.forEach((b) => b.classList.toggle('active', b.dataset.pref === st.preference));
}

const backend = new RenderBackend({
    view,
    canvas,
    container: stage,
    preference: 'auto',
    webglVersion,
    glslSource,
    onCanvasChange: (newCanvas, info) =>
    {
        newCanvas.id = 'webgpu';
        updateStatus(backend.status);
        // 宿主可在此重新绑定指针/键盘/选择状态；场景对象/相机等无需重建
        void info;
    },
    onStatusChange: updateStatus,
});

backend.init().then(() =>
{
    updateStatus(backend.status);
    ticker.onframe(() =>
    {
        backend.submit(viewLogic.submit);
    });
}).catch((e) =>
{
    reasonEl.textContent = `渲染器初始化失败：${String((e as Error)?.message ?? e)}`;
});

buttons.forEach((b) =>
{
    b.addEventListener('click', () =>
    {
        backend.switchTo(b.dataset.pref as 'auto' | 'webgl' | 'webgpu').catch((e) =>
        {
            reasonEl.textContent = `切换失败：${String((e as Error)?.message ?? e)}`;
        });
    });
});
