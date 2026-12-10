import { WebGPU } from '@feng3d/webgpu';
import { getTaskScheduler, logic, reactive, ticker } from 'feng3d';
import type { Object3D, TaskHandle, View } from 'feng3d';

/**
 * 分帧多任务示例（issue #57 阶段 1）。
 *
 * 演示「把一次很重的批量创建摊到多帧里」：默认 400 个立方体，每帧只生成 `perStep` 个，
 * 左侧面板显示进度、每帧实际推进的步数与耗时。
 *
 * 关键点：任务注册在**引擎全局调度器**（`getTaskScheduler()`）上，页面**不调用**
 * `scheduler.update()`——由 `View` 的每帧更新（`updateView`）驱动。因此这里能跑通，
 * 就说明「调度器 ↔ View 每帧更新」这条对接链路是通的。
 *
 * URL 参数：
 * - `?count=800` 对象总数（默认 400）
 * - `?perStep=40` 每步生成数（默认 20，即每帧最多推进这么多对象）
 * - `?render=0` 无绘制模式：不初始化 WebGPU、不提交渲染，只跑分帧任务并刷新面板
 *   （给没有 GPU 的验收环境用；仍然读 `viewLogic.submit`，所以 View 每帧更新照常驱动调度器）
 */
const params = new URLSearchParams(location.search);
const count = Math.max(1, parseInt(params.get('count') ?? '400', 10) || 400);
const perStep = Math.max(1, parseInt(params.get('perStep') ?? '20', 10) || 20);
const steps = Math.ceil(count / perStep);
const renderEnabled = params.get('render') !== '0';

const webgpuCanvas = document.getElementById('webgpu') as HTMLCanvasElement;
const barFill = document.getElementById('barFill') as HTMLDivElement;
const progressText = document.getElementById('progressText') as HTMLDivElement;
const statsText = document.getElementById('stats') as HTMLDivElement;
const restartButton = document.getElementById('restart') as HTMLButtonElement;

/** 无绘制模式（`?render=0`）下不初始化 WebGPU：headless 验收机通常没有可用适配器 */
const webgpu = renderEnabled ? await new WebGPU().init() : undefined;

// 共享 geometry / material：几百个对象共用同一份数据，
// 把「GPU 资源创建」排除在本示例的度量之外，只看分帧生成对象的开销。
const geometry = { __type__: 'CubeGeometry' } as const;
const material = {
    __type__: 'ColorMaterial',
    uniforms: { u_diffuseInput: { __type__: 'Color4', r: 0.42, g: 0.6, b: 0.86, a: 1 } },
} as const;

/** 网格间距与边长（立方体默认尺寸 1，留 0.6 的空隙） */
const spacing = 1.6;
const side = Math.ceil(Math.sqrt(count));
const half = (side - 1) * spacing / 2;

/** 本轮生成的对象挂在这个分组节点下（重开时整棵替换，便于一次清空） */
let spawnRoot: Object3D = { __type__: 'Object3D', name: 'Spawned', children: [] };

const view: View = {
    __type__: 'View',
    canvas: webgpuCanvas,
    root: {
        __type__: 'Object3D',
        name: 'Untitled',
        components: [
            {
                __type__: 'Scene',
                background: { __type__: 'Color4', r: 0.11, g: 0.11, b: 0.12, a: 1 },
            },
        ],
        children: [
            {
                __type__: 'Object3D',
                name: 'Main Camera',
                position: { x: 0, y: 0, z: Math.max(side * spacing * 1.3, 6) },
                components: [{ __type__: 'PerspectiveCamera' }],
            },
            spawnRoot,
        ],
    },
};
const viewLogic = logic(view);

/** 已生成的对象数（本轮） */
let created = 0;
let handle: TaskHandle | undefined;

/**
 * 造一个立方体（纯数据字面量，符合「纯数据声明式」规范）。
 *
 * @param index 序号（决定在网格里的位置）
 */
function createCube(index: number): Object3D
{
    return {
        __type__: 'Object3D',
        name: `Cube-${index}`,
        position: {
            x: (index % side) * spacing - half,
            y: Math.floor(index / side) * spacing - half,
            z: 0,
        },
        components: [{
            __type__: 'MeshRenderer',
            geometry,
            material,
        }],
    };
}

/**
 * 注册（或重新注册）分帧生成任务。
 *
 * 每推进 1 步生成 `perStep` 个对象；总共 `steps` 步。调度器按每帧预算决定本帧推进几步，
 * 因此对象是一批批出现的，而不是一帧内全建完。
 */
function startTask(): void
{
    handle?.cancel();

    // 换一棵新的分组节点：一次 reactive 写入就清掉上一轮的全部对象
    const nextSpawnRoot: Object3D = { __type__: 'Object3D', name: 'Spawned', children: [] };
    const r_root = reactive(view.root);
    const children = (r_root.children ?? []).filter((child) => child !== spawnRoot);
    children.push(nextSpawnRoot);
    r_root.children = children;
    spawnRoot = nextSpawnRoot;
    created = 0;

    handle = getTaskScheduler().add({
        kind: 'step',
        name: 'spawn-cubes',
        totalSteps: steps,
        step: () =>
        {
            const r_children = reactive(spawnRoot).children!;
            for (let i = 0; i < perStep && created < count; i++)
            {
                r_children.push(createCube(created));
                created++;
            }

            return created >= count;
        },
    });
}

startTask();

let frames = 0;
let lastHudUpdate = 0;

ticker.onframe(() =>
{
    // submit getter 内部会先 updateView（推进全局调度器），再求值渲染链。
    // 无绘制模式下也照样求值：本示例验证的就是这条「View 每帧驱动调度器」的链路。
    const submit = viewLogic.submit;
    if (webgpu) webgpu.submit(submit);
    frames++;

    const task = handle;
    if (!task) return;

    // 文本每 100ms 刷一次即可，避免每帧写 DOM 反过来影响本示例的时序
    const now = performance.now();
    if (now - lastHudUpdate < 100 && task.state !== 'done') return;
    lastHudUpdate = now;

    const scheduler = getTaskScheduler();
    const percent = Math.round(task.progress * 100);
    const renderNote = renderEnabled ? '' : ' · 无绘制模式（?render=0）';

    barFill.style.width = `${percent}%`;
    progressText.textContent = `进度：${percent}%（${task.doneSteps}/${steps} 步，已生成 ${created}/${count} 个）`;
    statsText.textContent = `状态 ${task.state} · 本帧推进 ${scheduler.lastFrameSteps} 步 / `
        + `${scheduler.lastFrameTime.toFixed(2)}ms · 第 ${frames} 帧${renderNote}`;
});

restartButton.addEventListener('click', () =>
{
    startTask();
    lastHudUpdate = 0;
});

// 供人工 / e2e 探测（不参与画面）
(window as unknown as { __taskDemo: () => unknown }).__taskDemo = () =>
{
    const scheduler = getTaskScheduler();

    return {
        count,
        perStep,
        steps,
        created,
        frames,
        progress: handle ? handle.progress : 0,
        state: handle ? handle.state : '(none)',
        lastFrameSteps: scheduler.lastFrameSteps,
        lastFrameTime: scheduler.lastFrameTime,
    };
};
