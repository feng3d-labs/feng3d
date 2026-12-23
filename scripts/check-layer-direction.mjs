/**
 * R1：依赖方向只向下（issue #75）。
 *
 * 分层蓝图见 `docs/ARCHITECTURE_V2.md` §2.1：只允许上层依赖下层，同层之间不得互相依赖。
 *
 * 为什么不是 `eslint import/no-restricted-paths`：本仓 ESLint 是 flat config + 新版 eslint，
 * `eslint-plugin-import` 装不上（peer 冲突 ERESOLVE，实测），而它的 zones 需要逐层写路径映射。
 * 这里直接按 **package.json 的包级依赖**做同一件事——比 import 语句粒度更稳（不受相对路径、
 * 类型导入、barrel re-export 的影响），且零新依赖。
 *
 * 存量向上依赖冻结在 `scripts/layer-direction-baseline.json`：**新增即失败**，已存在的允许保留
 * （issue #75 的验收就是"CI 能拦截**新增**的跨层依赖"）。要清偿存量时，删掉基线里的对应条目即可。
 *
 * ## 入口守卫与判据函数（issue #652）
 *
 * 本脚本此前是「模块顶层直接执行 + `process.exit`」，于是 `scripts/test/` 无法 import 它来测判据，
 * 只能靠「在真仓库上跑一遍 exit 0」——而判据漏报时真仓库当然也是 exit 0，正好发现不了。
 * 现在顶层执行收进 `main()`、公开判据函数（`collectPackages` / `collectLayerViolations` /
 * `diffAgainstBaseline`），并加入口守卫：只有**直接运行本文件**才执行 main，被 import 时零副作用。
 * 判据回归见 `scripts/test/gateCriteriaUnits.spec.ts` 与 `scripts/test/gateExitCodes.spec.ts`。
 *
 * 用法：
 *   node scripts/check-layer-direction.mjs            # 校验（CI 用）
 *   node scripts/check-layer-direction.mjs --update   # 用当前实测重写基线（清偿后使用）
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertScanVolume } from './scan-volume.mjs';

/** 分层（§2.1）：level 越大越上层 */
export const LAYERS = [
    {
        level: 0,
        name: 'Layer 0 基础库',
        packages: [
            '@feng3d/reactivity', '@feng3d/math', '@feng3d/event', '@feng3d/polyfill',
            '@feng3d/path', '@feng3d/serialization', '@feng3d/watcher', '@feng3d/filesystem',
            '@feng3d/shortcut', '@feng3d/error-logger', '@feng3d/tsl',
        ],
    },
    { level: 1, name: 'Layer 1 渲染抽象', packages: ['@feng3d/webgpu', '@feng3d/webgl'] },
    { level: 3, name: 'Layer 3 引擎核心', packages: ['feng3d'] },
    {
        level: 4,
        name: 'Layer 4 领域模块',
        packages: ['@feng3d/particlesystem', '@feng3d/terrain', '@feng3d/addons', '@feng3d/assets', '@feng3d/cannon-plugin', '@feng3d/navigation', '@feng3d/virtual-mesh'],
    },
    {
        level: 5,
        name: 'Layer 5 工具与生态',
        packages: ['@feng3d/objectview', '@feng3d/ui', '@feng3d/vscode-3dviewer', 'feng3d-editor', 'eslint-plugin-feng3d'],
    },
    {
        level: 6,
        name: 'Layer 6 编辑器插件',
        packages: ['@feng3d/editor-plugin-rotate'],
    },
];

/** 包名 → 层级（判据的查表依据；`collectLayerViolations` 允许注入替身清单做单测） */
export const LEVEL_OF = new Map();

for (const layer of LAYERS)
{
    for (const pkg of layer.packages) LEVEL_OF.set(pkg, layer.level);
}

/**
 * 不属于引擎依赖图的 workspace 包（不参与 R1 分层）。
 * 目前只有官网静态快照 `packages/feng3d.com`（见其 README.md）。
 */
export const NON_ENGINE_DIRS = new Set(['feng3d.com']);

/**
 * 收集 workspace 包名 → 依赖集合。
 *
 * @param {string} root 仓库根（CLI 用 `process.cwd()`；单测可指向临时目录）
 * @returns {{ packages: Map<string, { dir: string, deps: string[], missing: string[] }>, parseFailures: string[] }}
 */
export function collectPackages(root)
{
    const result = new Map();
    /** 目录里存在 package.json、却读不出来或解析失败的（不能静默跳过——那是判据的又一种空转） */
    const parseFailures = [];

    for (const dir of readdirSync(join(root, 'packages'), { withFileTypes: true }))
    {
        if (!dir.isDirectory()) continue;
        if (NON_ENGINE_DIRS.has(dir.name)) continue;

        const pkgFile = join(root, 'packages', dir.name, 'package.json');

        // 目录里没有 package.json 的不是 workspace 包，跳过是合法的
        if (!existsSync(pkgFile)) continue;

        let json;

        try
        {
            json = JSON.parse(readFileSync(pkgFile, 'utf8'));
        }
        catch (error)
        {
            parseFailures.push(`${dir.name}（${error.message}）`);
            continue;
        }

        const deps = Object.keys(json.dependencies ?? {});
        const missing = deps.filter((d) => (d.startsWith('@feng3d/') || d === 'feng3d') && !LEVEL_OF.has(d));

        result.set(json.name, { dir: dir.name, deps, missing });
    }

    return { packages: result, parseFailures };
}

/**
 * 判据本体：找出「上层依赖下层」被违反的边，以及未登记层级的包。
 *
 * @param {Map<string, { deps: string[] }>} packages 包名 → 依赖集合
 * @param {Map<string, number>} [levels] 包名 → 层级（默认用 LAYERS 生成的 LEVEL_OF）
 * @returns {{ violations: string[], unclassified: string[] }} violations 形如 `上层 -> 下层`，已排序
 */
export function collectLayerViolations(packages, levels = LEVEL_OF)
{
    const violations = [];
    const unclassified = [];

    for (const [name, info] of packages)
    {
        const fromLevel = levels.get(name);

        if (fromLevel === undefined)
        {
            unclassified.push(name);
            continue;
        }

        for (const dep of info.deps)
        {
            const toLevel = levels.get(dep);

            if (toLevel === undefined) continue;             // 第三方 / 未登记的 @feng3d-plugins
            if (toLevel > fromLevel) violations.push(`${name} -> ${dep}`);
        }
    }

    violations.sort();

    return { violations, unclassified };
}

/**
 * 把实测违规与基线对比：`added` 是本次新增（门禁失败的原因），`fixed` 是基线里已消失的存量。
 *
 * @param {string[]} violations 本次实测违规
 * @param {string[]} baseline 基线登记的存量违规
 * @returns {{ added: string[], fixed: string[] }}
 */
export function diffAgainstBaseline(violations, baseline)
{
    const baselineSet = new Set(baseline);
    const currentSet = new Set(violations);

    return {
        added: violations.filter((v) => !baselineSet.has(v)),
        fixed: baseline.filter((v) => !currentSet.has(v)),
    };
}

/** 主流程：扫描 → 判据 → 与基线对比 → 打印 / 退出码 */
export function main()
{
    const ROOT = process.cwd();
    const BASELINE_FILE = join(ROOT, 'scripts', 'layer-direction-baseline.json');

    const { packages, parseFailures } = collectPackages(ROOT);

    if (parseFailures.length > 0)
    {
        console.error(`❌ packages/ 下有 ${parseFailures.length} 个 package.json 存在却解析失败（不能静默跳过）：`);
        for (const failure of parseFailures) console.error(`  - ${failure}`);
        process.exit(1);
    }

    assertScanVolume({
        label: 'R1 依赖方向扫描（packages/ 下的 workspace 包）',
        count: packages.size,
        min: 1,
        detail: '扫描根：packages/（目录里存在 package.json 的才算一个 workspace 包）；扫到 0 个说明扫描根被改坏。',
    });

    const { violations, unclassified } = collectLayerViolations(packages);

    if (process.argv.includes('--update'))
    {
        writeFileSync(BASELINE_FILE, `${JSON.stringify({ violations }, null, 4)}\n`, 'utf8');
        console.log(`已写入基线：${violations.length} 条向上依赖`);
        violations.forEach((v) => console.log(`  ${v}`));
        process.exit(0);
    }

    const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8')).violations ?? [];
    const { added, fixed } = diffAgainstBaseline(violations, baseline);

    if (unclassified.length > 0)
    {
        console.error(`❌ 以下 workspace 包未在 LAYERS 里登记层级：${unclassified.join(', ')}`);
        console.error('   新增包时请先在 scripts/check-layer-direction.mjs 的 LAYERS 里登记。');
        process.exit(1);
    }

    if (added.length > 0)
    {
        console.error(`❌ 新增跨层（向上）依赖 ${added.length} 条（R1，issue #75）：`);
        added.forEach((v) => console.error(`  + ${v}`));
        console.error('\n只允许上层依赖下层：把共用的类型/工具下沉到更低的层，或改由上层注入。');
        process.exit(1);
    }

    console.log(`✅ 依赖方向检查通过：无新增向上依赖（存量 ${violations.length} 条已冻结在基线）`);

    if (fixed.length > 0)
    {
        console.log(`   提示：基线里有 ${fixed.length} 条已不再违规，可跑 --update 收紧：`);
        fixed.forEach((v) => console.log(`     - ${v}`));
    }
}

// 入口守卫：只有直接运行本文件才执行；被 scripts/test/ import 时不执行（issue #652）。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
