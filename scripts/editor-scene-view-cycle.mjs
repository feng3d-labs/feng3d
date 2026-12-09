#!/usr/bin/env node
/**
 * 运行时自检：**反复卸载/重建场景视图**不该出现引擎侧响应式风暴（issue #177），
 * 且**每次重建后视图必须真的回来**（issue #942）。
 *
 * ## 为什么需要它
 *
 * 关掉「场景」面板插件会**卸载场景视图**（面板组件销毁 → 视图里的对象树被摘下来），
 * 再打开会重建它。反复几次曾在无 GPU 的 headless 环境里稳定复现两条**引擎侧**报错
 * （堆栈一帧都不在插件代码里）：
 *
 * ```
 * RangeError: Maximum call stack size exceeded
 *     at setParent (Container.ts) / EffectReactivity._func (Container.ts) / batchRun
 * TypeError: Cannot read properties of undefined (reading 'elements')
 *     at Matrix4x4.append / ComputedReactivity._func (Object3D.ts)
 * ```
 *
 * 单元测试（`packages/feng3d/src/core/SceneViewCycle.spec.ts`）能在 node 里固定住"摘挂子树不抛异常"，
 * 但**复现不了那条爆栈**——它要真的卸载/重建编辑器视图才会踩到。所以这条判据必须开真页面跑。
 *
 * ## 为什么还要判"视图回来"（issue #942）
 *
 * 原来的判据只覆盖**引擎侧报错**与**场景数据有没有坏**——而 `scene.validate` 走的是场景数据，
 * 根本不经过 `EditorView`。于是"面板重开后视图没回来"不产生任何报错、也不改场景数据：
 * 页面上没有场景视图，`view.probe` / `view.screenshot` / `camera.focus` 全部报
 * 「找不到编辑器视图」，脚本却全绿。这条缺口是 #942 暴露出来的——**"没报错"不等于"回来了"**。
 *
 * ## 判据
 *
 * 1. 连续 3 轮"关掉场景面板 → 打开"，**不出现**引擎侧风暴（`Maximum call stack` /
 *    `reading 'elements'`）——pageerror 与控制台 error 都算；
 * 2. **每轮重建后 `EditorView` 必须存在**（`view.probe` 不报「找不到编辑器视图」）；
 * 3. 三轮之后场景画布恰好一个（不重复创建、不消失）；
 * 4. 没有别的页面级报错；
 * 5. 折腾完场景**没被弄坏**（对象数 / 可渲染对象数 / 三角面数与之前一致）。
 *
 * 用法：
 *   node scripts/editor-scene-view-cycle.mjs --open          # 自己开页面（CI 用这个）
 *   node scripts/editor-scene-view-cycle.mjs --target x      # 多页面时定向投递
 *
 * 退出码：0 全部通过；1 有断言失败。
 */
import { resolveBridgeBase } from './editor-bridge-base.mjs';
import { openBridgePage } from './editor-bridge-page.mjs';

const PREFIX = '/__editor-bridge';

/** 「场景」面板插件：关掉它会卸载场景视图，打开会重建（issue #180 后面板各自成插件） */
const SCENE = '@feng3d/editor-plugin-scene';

/** 本 issue 的两种报错特征（用特征而不是全文：堆栈里的行号会随代码变动） */
const STORM_PATTERN = /Maximum call stack|reading 'elements'/;

/** 从命令行读选项 */
function readOption(name, fallback = '')
{
    const i = process.argv.indexOf(name);

    return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
}

const openPage = process.argv.includes('--open');
const target = readOption('--target', openPage ? 'scene-view-cycle' : 'default');
const base = await resolveBridgeBase(readOption('--url') || undefined);

let total = 0;
let failed = 0;

/**
 * 跑一条断言。
 *
 * @param {string} title 判据描述
 * @param {boolean} condition 是否成立
 * @param {string} detail 补充信息
 */
function check(title, condition, detail = '')
{
    total++;
    if (condition) console.log(`  PASS  ${title}${detail ? ` — ${detail}` : ''}`);
    else { failed++; console.log(`  FAIL  ${title}${detail ? ` — ${detail}` : ''}`); }
}

const opened = openPage ? await openBridgePage(base, target) : null;
const page = opened?.page ?? null;

/** 控制台 error（headless 无 WebGPU 的设备报错由 STORM_PATTERN 排除，不影响判据） */
const consoleErrors = [];
page?.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

/**
 * 调桥接方法（带定向投递与结果轮询）。
 *
 * @param {string} method 方法名
 * @param {object} params 参数
 * @returns {Promise<unknown>} 结果
 */
async function call(method, params = {})
{
    const res = await fetch(`${base}${PREFIX}/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(target ? { method, params, target } : { method, params }),
    });
    const { id } = await res.json();
    for (; ;)
    {
        const payload = await (await fetch(`${base}${PREFIX}/result?id=${encodeURIComponent(id)}`)).json();
        if (payload.pending) { await new Promise((r) => setTimeout(r, 120)); continue; }
        if (payload.ok === false) throw new Error(`${method}: ${payload.error}`);

        return payload.result;
    }
}

/** 场景规模（判"折腾完没被弄坏"用） */
async function sceneScale()
{
    const stats = (await call('scene.validate', { issues: 1 })).stats;

    return `objects=${stats.objects} renderers=${stats.renderers} triangles=${stats.triangles}`;
}

/**
 * 编辑器视图是否还在（issue #942 的判据）。
 *
 * 为什么必须单独判：这个脚本原来是"三轮关/开场景面板"，但只看**引擎侧有没有爆栈**与
 * **场景数据有没有坏**——而 `scene.validate` 走的是场景数据，**完全不经过 `EditorView`**。
 * 于是"面板重开后视图没回来"（`getActiveEditorView()` 为 null）能从这个脚本底下溜过去：
 * 页面上没有场景视图、`view.probe` / `view.screenshot` / `camera.focus` 全部失效，脚本却全绿。
 *
 * @returns {{ ok: true } | { ok: false, missing: boolean, message: string }} 视图状态；
 *   `missing` 为 true 表示**确实是"视图不存在"**（区别于"视图在、WebGPU 还没初始化好"）
 */
async function editorViewState()
{
    try
    {
        await call('view.probe');

        return { ok: true };
    }
    catch (error)
    {
        const message = String(error?.message ?? error);

        // 只有这条错误是"面板没挂载 / EditorView 没创建"；无 GPU 的 runner 上
        // `view.probe` 会因为 WebGPU 未就绪而报别的错，那不是本判据要抓的东西
        return { ok: false, missing: message.includes('找不到编辑器视图'), message };
    }
}

/** 场景画布个数（`--open` 时有页面才判；不依赖界面文案，避开 CI 的语言差异） */
async function sceneCanvasCount()
{
    if (!page) return null;

    return page.$$eval('#scene-canvas', (nodes) => nodes.length);
}

console.log(`[场景视图卸载/重建] ${base}（target=${target ?? '默认'}）`);

try
{
    const before = await sceneScale();

    // ---- 三轮卸载 / 重建（现场是 3 轮就能复现） ------------------------------
    for (let round = 1; round <= 3; round++)
    {
        await call('editor.setPlugin', { id: SCENE, enabled: false });
        await new Promise((r) => setTimeout(r, 400));
        await call('editor.setPlugin', { id: SCENE, enabled: true });
        await new Promise((r) => setTimeout(r, 600));
        console.log(`  第 ${round} 轮：卸载 → 重建完成`);

        // issue #942：**重开之后视图必须真的回来**。只判"没爆栈"会让这条缺陷静默漏网
        const viewState = await editorViewState();
        check(`第 ${round} 轮重建后场景视图已回来（EditorView 存在）`, !viewState.missing,
            viewState.missing ? viewState.message : (viewState.ok ? 'view.probe 可用' : `view.probe 暂不可用（非"视图缺失"，跳过）：${viewState.message}`));
    }

    // 画布判据：`SceneView` 挂载后才会建 `#scene-canvas`（不依赖界面文案，避开 CI 语言差异）
    const canvasCount = await sceneCanvasCount();
    if (canvasCount !== null)
    {
        check('三轮之后场景画布恰好一个（视图没被重复创建、也没消失）', canvasCount === 1, `canvas=${canvasCount}`);
    }

    // 让响应式批次与渲染回调都跑完，再看报错
    await new Promise((r) => setTimeout(r, 1500));

    const pageErrors = opened?.pageErrors ?? [];
    const storm = [...pageErrors, ...consoleErrors].filter((message) => STORM_PATTERN.test(String(message)));

    check('反复卸载/重建场景视图不出现响应式风暴（爆栈 / undefined.elements）',
        storm.length === 0,
        storm.length > 0 ? String(storm[0]).split('\n').slice(0, 3).join(' | ') : '0 条');

    check('没有页面级报错', pageErrors.length === 0,
        pageErrors.slice(0, 2).map((m) => String(m).split('\n')[0]).join(' | '));

    const after = await sceneScale();
    check('折腾完场景没被弄坏（规模与之前一致）', after === before, `${before} → ${after}`);
}
finally
{
    // 自己开的浏览器必须关掉，否则进程不退出（CI 上表现为"卡住不结束"）
    await opened?.close();
}

console.log(`\n共 ${total} 项：通过 ${total - failed}，失败 ${failed}`);
process.exit(failed === 0 ? 0 : 1);
