/**
 * 项目自己的运行入口（模板）。
 *
 * ## 形态
 *
 * 项目是标准 npm 工程：引擎与 WebGPU 后端来自 `package.json`，由 Vite 打包；
 * 场景保持纯数据（`{ __type__: 'Object3D', … }`），读出 JSON 后直接交给 `logic(view)`。
 * 不加载全局脚本、不读取 `project.js`、也不反序列化成旧式类实例。
 *
 * ## 用法
 *
 * ```bash
 * npm install
 * npm run dev
 * npm run build
 * ```
 *
 * 首次创建项目时编辑器只写骨架，**不会自动联网安装依赖**；用户（或宿主）需要先执行
 * `npm install`。离线机器应使用本地 npm 缓存或私有 registry。
 */
import { WebGPU } from '@feng3d/webgpu';
import * as feng3d from 'feng3d';

/** 场景文件路径，可用 `?scene=xxx.json` 覆盖 */
const scenePath = (new URLSearchParams(location.search).get('scene') ?? 'scenes/default.scene.json')
    .replace(/^\/+/, '');

/** 渲染画布（见 index.html） */
const canvas = document.getElementById('webgpu');

/**
 * 更新运行状态，供浏览器手动验收与 headless 冒烟断言。
 *
 * `objects > 0` 证明场景已读到；`started` 只在 WebGPU 初始化成功后才为 true。
 * 无 GPU 的 CI 仍能区分“场景/模块加载失败”和“环境没有 WebGPU adapter”。
 *
 * @param {{ started: boolean, objects: number, error: string | null, frames: number }} state 当前状态
 */
function setRunState(state)
{
    window.__RUN_PREVIEW__ = state;
}

/**
 * 数一棵对象树（含自身）。
 *
 * @param {object | undefined} object 根对象
 * @returns {number} 对象总数
 */
function countObjects(object)
{
    if (!object) return 0;

    const children = object.children ?? [];

    return 1 + children.reduce((sum, child) => sum + countObjects(child), 0);
}

/**
 * 显式装配项目运行形态的只读文件系统。
 *
 * 当前已发布到 npm 的 `feng3d@0.9.x` 尚未导出仓库内新增的 `installHttpFS()` /
 * `installReadFS()` 助手，因此这里按其等价语义直接装配公开的类，并保留“只填空槽位”
 * 的幂等约束。待下一版发布包含两个助手后，可改为调用助手而无需改变模板结构。
 */
function installReadOnlyFS()
{
    if (!feng3d.FS.basefs) feng3d.FS.basefs = new feng3d.HttpFS();
    if (!feng3d.FS.fs) feng3d.FS.fs = new feng3d.ReadFS();
}

/**
 * 有 `resource.json` 时才初始化资源索引。
 *
 * 纯数据场景不依赖资源清单；空白新项目没有该文件。先用 `fetch` 探测可避免底层 loader
 * 把正常的“无资源清单”打成控制台 404，同时保留用户后续添加资源目录后的完整初始化。
 */
async function initResourceSystem()
{
    const response = await fetch('resource.json', { cache: 'no-store' });

    if (!response.ok)
    {
        console.info('[run] 没有 resource.json，按无资源索引的纯数据场景启动');
        return;
    }

    // 消费响应，避免无意义的 keep-alive 悬挂；真正的反序列化仍由 ReadRS 统一负责。
    await response.arrayBuffer();

    try
    {
        await feng3d.ReadRS.rs.init();
    }
    catch (error)
    {
        console.warn('[run] 资源系统未初始化（只读 FS 且资源清单不完整）：', error);
    }
}

/** 启动项目 */
async function main()
{
    if (!(canvas instanceof HTMLCanvasElement))
    {
        throw new Error('需要一个 <canvas id="webgpu">（见 index.html）');
    }

    setRunState({ started: false, objects: 0, error: null, frames: 0 });
    installReadOnlyFS();
    await initResourceSystem();

    const scene = JSON.parse(await feng3d.FS.fs.readString(scenePath));
    const objects = countObjects(scene);

    // 先记录场景读取结果，再碰 GPU：没有 adapter 的机器也能证明模板的模块与数据链是通的。
    setRunState({ started: false, objects, error: null, frames: 0 });

    const webgpu = await new WebGPU({ canvasId: 'webgpu' }).init();
    const view = { __type__: 'View', canvas, root: scene };
    const viewLogic = feng3d.logic(view);

    if (!viewLogic) throw new Error('视图类型未注册：`logic(view)` 返回 null');

    let frames = 0;

    feng3d.ticker.onframe(() =>
    {
        webgpu.submit(viewLogic.submit);
        frames += 1;

        if (frames % 10 === 0)
        {
            setRunState({ started: true, objects, error: null, frames });
        }
    });

    setRunState({ started: true, objects, error: null, frames: 0 });
    console.log(`[run] 已启动：${scenePath}（${objects} 个对象）`);
}

main().catch((error) =>
{
    const message = error instanceof Error ? error.message : String(error);
    const previous = window.__RUN_PREVIEW__;

    // 失败如实暴露；保留已经算出的对象数，便于区分数据链失败与 GPU 环境限制。
    console.error('[run] 启动失败：', error);
    setRunState({
        started: false,
        objects: previous?.objects ?? 0,
        error: message,
        frames: previous?.frames ?? 0,
    });
});
