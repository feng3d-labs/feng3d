/**
 * R3：纯数据声明式——禁止对「纯数据类」使用 `new`（issue #353）。
 *
 * 规范：`AGENTS.md` §2 与 §11 要求纯数据类一律用 `__type__` 字面量声明
 * （`{ __type__: 'CubeGeometry', ... }`），不许 `new CubeGeometry()`。
 * §15 的元规则要求每条规范必须有机器执行者——此前 R3 那行写的自研规则
 * `feng3d/no-imperative-construction` **并不存在**，R3 因此一直没有执行者。
 *
 * ## 判据的名单从哪来
 *
 * 「纯数据类」名单**不在这里硬编码**，而是与 `scripts/gen-objectview-schema.mjs` 同源：
 * 该生成器的产物 `packages/editor/src/vue-app/objectview/generated/dataTypeSchema.ts`
 * 里的顶层键，就是「自带 `readonly __type__: '<字面量>'` 的导出 interface」全集
 * （66 个）。本脚本直接用 TS 编译器 API **读那份产物的 AST** 取键——名单随生成器
 * 一起变，不会两处漂移。
 *
 * ## 两处 math 豁免已收回（issue #134 阶段 C 收尾）
 *
 * 本脚本原先有两处豁免，都只为 `@feng3d/math` 里 `Color3` / `Color4` / `Vector2` /
 * `Vector3` / `Vector4` 的**同名 class** 而存在：
 *
 * 1. `SKIP_PACKAGES = new Set(['packages/math'])`——整个 math 包跳过；
 * 2. `CLASS_PROVIDERS = ['packages/math']`——别的包从 math 导入同名 class 时放行。
 *
 * 阶段 C（C-a…C-f）删掉了 math 里全部 19 个数值 / 几何 class，这 5 个名字在 math 里
 * **已经是纯数据 interface**（与 feng3d 里的同名 interface 同源），两处豁免**再无豁免对象**，
 * 是纯死代码——留着反而会把 `new Vector3()` 这类真违规放过去。因此 C 收尾一并删除，
 * 并把基线按实测收紧（旧基线里 12 条存量早已在 HEAD 上不存在）。
 *
 * ## 判据 = 名字 + **导入来源**（issue #586）
 *
 * 「名字在纯数据类名单里」还不够：**本地 class 与纯数据类同名时同样会命中**（cornell 的
 * `Scene` 就是如此）。所以判据同时要求「该名字是从引擎侧模块导入的」：
 *
 * - 来源是 `@feng3d/*` 或裸包名 `feng3d`（引擎聚合包）→ 视为引擎侧，`new` 即违规；
 * - 来源是相对 / 绝对路径且**解析后**落在仓库内 `packages/<包>/src/` 下 → 同样视为引擎侧；
 * - 来源是别的相对路径（示例自己的 `./scene`）、第三方裸模块名 → **不是**引擎侧，不报。
 *
 * **别名按来源判**：`import { Vector3 as V3 } from '@feng3d/math'` 之后 `new V3()` 报的是
 * 纯数据类 `Vector3`——判的是「导入的原始名 + 来源」，不是本地别名。
 *
 * **无法判定来源时的取舍（有意朝「不误报」倒）**：
 *
 * - 动态 `import('...')`：本脚本是行级正则判据，看不见动态导入；`new (await
 *   import('...')).Vector3()` 这种形态同样匹配不到 `new Name(`——这是本门禁的既有盲区，
 *   与本次改动无关（真要用它写纯数据类构造，需要先有 `__type__` 字面量的替代品再说）；
 * - `import * as ns from '...'` 命名空间导入：不会产生 `new Name(` 形态的绑定，不涉及；
 * - **相对路径来源一律按解析后的真实位置判**（不要求文件存在）：落在 `packages/<包>/src/`
 *   之外即视为非引擎侧。这样「示例里的本地 class」（`./scene`）不会误报，而「示例从引擎
 *   src 相对导入」（`../../feng3d/src/...`）仍会被报；
 * - 第三方裸模块名（`some-third-party`）：无法证明是引擎侧，不报。
 *
 * 取舍原则：**宁可漏掉「来源写法无法静态解析」的极端情形（TS 本身也会先报错），
 * 也不把本地同名类型重新变成红门禁**——误报会让门禁从「可信」变成「绕过去」。
 *
 * ## 最后一处存量曾是「同名假阳性」（issue #134 R3 收尾，issue #586 修判据）
 *
 * 基线最后一条是 `packages/webgpu/examples/src/webgpu/cornell/index.ts::Scene`，
 * 它**不是**在用引擎的纯数据 interface `Scene`：那一行是 `import Scene from './scene'`，
 * 指向示例同目录的 `scene.ts`（`export default class Scene`，constructor 里构建顶点 / 索引 /
 * quad 数据，无 `__type__`），与引擎 `Scene` 毫无关系。本脚本的判据是「名字有导入 +
 * 名字在纯数据类名单里」、**不看导入来源**，于是把它误判成违规——按判据改成
 * `{ __type__: 'Scene' }` 会让示例直接崩掉（`radiosity.ts` / `rasterizer.ts` 要用
 * `scene.quads` / `scene.quadBuffer` / `scene.vertexAttributes`）。
 * 当时的处置是**重命名示例本地类** `Scene` → `CornellScene`（纯机械重命名、行为零变化），
 * 同名歧义与假阳性一起消失，但**判据本身仍不看导入来源**——同一类误报随时会再出现。
 * issue #586 把判据改成「按导入来源区分」（见上一节），cornell 那处即使不重命名也不会再误报；
 * 已合入的重命名**不回滚**（回滚只会产生无意义 diff，且 `CornellScene` 反而更清楚）。
 *
 * ## 为什么是「基线冻结 + 新增即失败」
 *
 * 实测全仓（`packages/**` + `examples/**`）曾有 **36 处**：`editor` 22、`examples/src` 13、
 * `webgpu/examples` 1（#353 正文统计，含注释里的旧写法）。editor 那 22 处**没有测试覆盖**
 * （它是 UI 应用），把 `new Object3D()` 改成字面量很可能引入静默行为差异，一次改完风险高。
 * 所以照 `check-toplevel-new.mjs` / `check-layer-direction.mjs` 的成熟做法：
 * 存量冻结在基线、**新增即失败**、清理完跑 `--update` 收紧。
 *
 * **现状：基线 `entries` 已为空（0 处）**——`examples/src` 的 12 处在阶段 C 收尾按实测收紧
 * （它们当时在 HEAD 上早已不存在），最后 1 处（cornell）经核实是上文的同名假阳性。
 *
 * 用法：
 *   node scripts/check-imperative-construction.mjs            # 校验（CI 用）
 *   node scripts/check-imperative-construction.mjs --update   # 重写基线
 *   node scripts/check-imperative-construction.mjs --list     # 打印全部存量
 *   node scripts/check-imperative-construction.mjs --stats    # 打印名单与统计
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, dirname, relative, resolve } from 'node:path';
import { assertScanVolume } from './scan-volume.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const ROOT = process.cwd();
const BASELINE = join(ROOT, 'scripts', 'imperative-construction-baseline.json');

/** schema 产物（纯数据类名单的来源，与 gen-objectview-schema.mjs 同源） */
const SCHEMA_FILE = 'packages/editor/src/vue-app/objectview/generated/dataTypeSchema.ts';

/** 扫描范围：引擎本体 + 示例 + webgpu 的示例 */
const SCAN_DIRS = ['packages'];

/** 跳过的目录（与 check-toplevel-new.mjs 对齐） */
/**
 * 跳过的目录名（与 check-toplevel-new.mjs 对齐）。
 * `feng3d.com` 是官网静态快照，`docs/_media/` 下的示例工程 `.ts` 不属本仓源码。
 */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'lib', 'public', '.git', 'tmp', 'feng3d.com']);

const args = process.argv.slice(2);
const update = args.includes('--update');
const list = args.includes('--list');
const stats = args.includes('--stats');

// ---------------------------------------------------------------------------
// 1. 纯数据类名单：读 dataTypeSchema.ts 的顶层键
// ---------------------------------------------------------------------------

/**
 * 取 schema 产物里 `DATA_TYPE_SCHEMA` 对象字面量的顶层键。
 *
 * 用 TS 编译器 API 而不是正则：字面量键既可能是 `'CubeGeometry'` 也可能是
 * `CubeGeometry`，且文件里还有别的对象字面量（字段描述），正则很容易连它们一起捞进来。
 *
 * @returns 纯数据类名集合
 */
function readPureDataNames()
{
    const file = join(ROOT, SCHEMA_FILE);

    let source;

    try
    {
        source = readFileSync(file, 'utf8');
    }
    catch
    {
        console.error(`❌ 读不到 schema 产物 ${SCHEMA_FILE}`);
        console.error('   先跑：node scripts/gen-objectview-schema.mjs');
        process.exit(1);
    }

    const sourceFile = ts.createSourceFile(SCHEMA_FILE, source, ts.ScriptTarget.Latest, true);
    const names = new Set();

    /** @param node 语法树节点 */
    function visit(node)
    {
        if (ts.isVariableDeclaration(node)
            && node.name.getText(sourceFile) === 'DATA_TYPE_SCHEMA'
            && node.initializer
            && ts.isObjectLiteralExpression(node.initializer))
        {
            for (const prop of node.initializer.properties)
            {
                if (prop.name) names.add(prop.name.getText(sourceFile).replace(/^'|'$/g, ''));
            }
        }

        ts.forEachChild(node, visit);
    }

    visit(sourceFile);

    return names;
}

// ---------------------------------------------------------------------------
// 2. 扫描源码，找 `new <纯数据类>` 且名字来自该纯数据 interface 的用法
// ---------------------------------------------------------------------------

/**
 * 把绝对路径转成仓库根相对路径（正斜杠）。
 *
 * @param file 绝对路径
 * @returns 相对路径
 */
function relOf(file)
{
    return relative(ROOT, file).replace(/\\/g, '/');
}

/**
 * 判断一个 import 来源是不是「纯数据类可能所在的引擎侧模块」（issue #586）。
 *
 * 口径见文件头「判据 = 名字 + 导入来源」一节：
 * - `@feng3d/*` 与裸包名 `feng3d` 是引擎包；
 * - 相对 / 绝对路径**解析后**落在仓库内 `packages/<包>/src/` 下，才是引擎源码。
 *   解析不要求文件存在（判据只看位置），因此 `./scene`（示例本地 class）与
 *   `../../feng3d/src/...`（引擎源码）能可靠区分开。
 *
 * @param source import 说明符（`'./scene'` / `'@feng3d/math'` / …）
 * @param fromFile 发起导入的文件绝对路径
 * @returns 是否属于引擎侧来源
 */
function isEngineSource(source, fromFile)
{
    if (source === 'feng3d' || source.startsWith('@feng3d/')) return true;

    // 非相对、非绝对 → 第三方裸模块名，无法证明是引擎侧
    if (!source.startsWith('.') && !source.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(source)) return false;

    const resolved = resolve(dirname(fromFile), source).replace(/\\/g, '/');
    const rel = relative(ROOT, resolved).replace(/\\/g, '/');

    return /^packages\/[^/]+\/src\//.test(rel);
}

/**
 * 收集文件里的 import 绑定：**本地名 → 导入的原始名 + 来源**（issue #586）。
 *
 * 旧实现只收集名字、丢掉来源，于是「本地 class 与纯数据类同名」会被误报
 * （cornell 的 `Scene`）。现在同时记来源，命中条件才能要求「名字确实来自引擎侧」。
 *
 * 别名（`import { Vector3 as V3 }`）记录为 `V3 → { imported: 'Vector3', source }`：
 * 判的是「导入的原始名」在不在纯数据类名单里，来源按同一个 specifier 判。
 * 默认导入（`import Scene from '...'`）没有原始名可查，按本地名记
 * （`Scene → { imported: 'Scene', source }`）——默认导出本来就没有对外名字。
 *
 * @param code 文件内容
 * @returns Map<本地名, { imported: string, source: string }[]>
 */
function importedNamesOf(code)
{
    const bindings = new Map();
    const cleaned = code.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');

    // 排除动态 `import(`（不是静态绑定，无法判来源）
    const RE = /\bimport\s+(?:type\s+)?(?!\()([\s\S]*?)\bfrom\s*['"]([^'"]+)['"]/g;

    /** @param local 本地名 @param imported 导入的原始名 @param source 来源 specifier */
    function add(local, imported, source)
    {
        if (!/^[A-Za-z_$][\w$]*$/.test(local)) return;

        const list = bindings.get(local) ?? [];

        list.push({ imported, source });
        bindings.set(local, list);
    }

    for (const m of cleaned.matchAll(RE))
    {
        const clause = m[1];
        const source = m[2];
        const named = clause.match(/\{([\s\S]*?)\}/);

        if (named)
        {
            for (const part of named[1].split(','))
            {
                const raw = part.trim();

                if (!raw) continue;

                const [imported, alias] = raw.split(/\s+as\s+/).map((s) => s.trim());

                // 显式别名按别名记本地名，原始名留给命中判据
                add(alias ?? imported, imported, source);
            }
        }

        // 默认导入（`import Color4 from '...'`）：原始名就是本地名
        const def = clause.replace(/\{[\s\S]*?\}/g, '').replace(/,/g, ' ').trim();

        if (/^[A-Za-z_$][\w$]*$/.test(def)) add(def, def, source);
    }

    return bindings;
}

/**
 * 扫描一段源码里的 `new <纯数据类>()`（抽出纯函数形态，便于脚本内自检喂合成样例）。
 *
 * 命中条件（两条缺一不可）：
 * 1. 该 `new` 用到的名字有 import 绑定，且**导入的原始名**在纯数据类名单里；
 * 2. 该绑定的来源是引擎侧（`isEngineSource`）——本地相对路径与第三方裸名不算。
 *
 * **没有导入**（文件内自己声明的 class / 全局）不报：那显然不是在用纯数据 interface 的名字。
 *
 * @param code 文件内容
 * @param file 文件绝对路径（判相对来源要用）
 * @returns 命中的纯数据类名列表（同一行多次出现会重复，与旧口径一致）
 */
function scanCode(code, file)
{
    const bindings = importedNamesOf(code);
    const hits = [];

    code.split(/\r?\n/).forEach((line) =>
    {
        const t = line.trim();

        if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;

        for (const m of t.matchAll(/\bnew\s+([A-Za-z_$][\w$]*)\s*\(/g))
        {
            const local = m[1];
            const sites = bindings.get(local);

            if (!sites) continue;

            const hit = sites.find((b) => PURE_DATA.has(b.imported) && isEngineSource(b.source, file));

            if (hit) hits.push(hit.imported);
        }
    });

    return hits;
}

/**
 * 扫描单个文件里的 `new <纯数据类>()`。
 *
 * @param file 绝对路径
 * @returns 命中的「相对路径::类型名」列表（同文件可多次重复出现）
 */
function scanFile(file)
{
    const rel = relOf(file);

    return scanCode(readFileSync(file, 'utf8'), file).map((name) => `${rel}::${name}`);
}

/**
 * 递归扫描目录下的 .ts 文件。
 *
 * @param dir 绝对路径
 * @param out 收集数组
 * @returns 收集数组
 */

/** 实际扫到的 .ts 文件数（扫描量自证，issue #652） */
let scannedFiles = 0;

function walk(dir, out = [])
{
    let entries;

    try
    {
        entries = readdirSync(dir);
    }
    catch
    {
        return out;
    }

    for (const name of entries)
    {
        if (SKIP_DIRS.has(name)) continue;

        const full = join(dir, name);

        if (statSync(full).isDirectory())
        {
            walk(full, out);
        }
        else if (name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.d.ts'))
        {
            scannedFiles++;
            out.push(...scanFile(full));
        }
    }

    return out;
}

// ---------------------------------------------------------------------------
// 4. 主流程
// ---------------------------------------------------------------------------

const PURE_DATA = readPureDataNames();

// ---- 做法 2（issue #652）：脚本内联合成样例自检 ----
//
// 门禁最怕永远绿。本脚本此前既无单测也无自检，判据一旦漏报（该报的不报）或误报
// （不该报的报），只能靠人读代码发现。issue #586 正是**误报**那一类：判据不看导入来源，
// 本地 class 与纯数据类同名即命中，cornell 的 `Scene` 被误判后只能靠重命名示例规避——
// 门禁本身没被修，同类误报随时会再出现。
//
// 所以这里把合成片段直接喂给判据，断言「该报的报、不该报的不报」，**在 `--update` 之前跑**：
// 判据坏了就绝不写基线。
//
// ⚠️ **局限（如实写在这里，别把它当万能）**：自检与判据**同文件同进程**，判据写错时自检会
// **一起错**——它发现不了「两处都错」，只能防**单点回归**。判据形状（含真实退出码接线）
// 另由 `scripts/test/imperativeConstruction.spec.ts` 用子进程守。
const SELF_CHECK_FILE = join(ROOT, 'packages/webgpu/examples/src/webgpu/cornell/index.ts');

const SELF_CHECKS = [
    {
        title: '★ 真违规：从 @feng3d/math 导入 Vector3 后 new Vector3() 报出',
        code: "import { Vector3 } from '@feng3d/math';\n\nexport const v = new Vector3();",
        expect: ['Vector3'],
    },
    {
        title: '★ 别名按来源判：import { Vector3 as V3 } 后 new V3() 报的是 Vector3',
        code: "import { Vector3 as V3 } from '@feng3d/math';\n\nexport const v = new V3();",
        expect: ['Vector3'],
    },
    {
        title: '★ 默认导入引擎包（裸名 feng3d）后 new 同名类 → 报出',
        code: "import CubeGeometry from 'feng3d';\n\nexport const g = new CubeGeometry();",
        expect: ['CubeGeometry'],
    },
    {
        title: '★ 相对路径指向仓库内 packages/<包>/src → 报出（示例从引擎 src 导入的形态）',
        code: "import { Scene } from '../../../../../feng3d/src/scene/Scene';\n\nexport const s = new Scene();",
        expect: ['Scene'],
    },
    {
        title: '★ issue #586 误报样例：本地 ./scene 的 class 与纯数据类 Scene 同名 → 不报',
        code: "import Scene from './scene';\n\nexport const s = new Scene();",
        expect: [],
    },
    {
        title: 'issue #586 误报样例（named 形态）：从 ./localScene 导入的 Scene → 不报',
        code: "import { Scene } from './localScene';\n\nexport const s = new Scene();",
        expect: [],
    },
    {
        title: '文件内自己声明的同名 class（无任何导入）→ 不报（原判据口径不能回退）',
        code: 'class Scene {}\n\nexport const s = new Scene();',
        expect: [],
    },
    {
        title: '第三方裸模块名来源的同名类 → 不报（无法证明是引擎侧）',
        code: "import { Vector3 } from 'some-third-party';\n\nexport const v = new Vector3();",
        expect: [],
    },
];

let selfCheckFailed = 0;

console.log('--- 自检（判据喂合成样例，issue #652 做法 2）---');

for (const check of SELF_CHECKS)
{
    const actual = scanCode(check.code, SELF_CHECK_FILE);
    const ok = actual.join('|') === check.expect.join('|');

    if (!ok) selfCheckFailed++;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${check.title}`
        + (ok ? '' : `（期望 [${check.expect.join(', ')}]，实际 [${actual.join(', ')}]）`));
}

if (selfCheckFailed > 0)
{
    console.error(`❌ 判据自检失败 ${selfCheckFailed} 条：判据被改坏了，先修判据再谈门禁结论（issue #652）。`);
    console.error('   注意：判据坏了时任何"存量已被清理、可以 --update"的提示都不可信，绝不要照做。');
    process.exit(1);
}

const found = SCAN_DIRS.flatMap((d) => walk(join(ROOT, d)));

assertScanVolume({
    label: 'R3 命令式构造扫描（SCAN_DIRS 下的 .ts 源文件）',
    count: scannedFiles,
    min: 1,
    detail: `扫描范围：${SCAN_DIRS.join('、')}；命名命中 ${found.length} 处（命中 0 处是合法状态——基线 entries 本就为空）。`,
});

assertScanVolume({
    label: 'R3 纯数据类名单（DATA_TYPE_SCHEMA 的顶层键）',
    count: PURE_DATA.size,
    min: 1,
    detail: `名单来源：${SCHEMA_FILE}（名单为空时判据找不到任何目标，会静默通过）。`,
});

/**
 * 「文件::类型」→ 出现次数。
 *
 * **为什么不只记组合、还要记次数**：只记组合的话，同一个文件里同一类型**新增第 2 处**
 * 时组合不变，门禁会漏报（实测：在 `GeometryTest.ts` 里再加一个 `new CubeGeometry()`
 * 时计数不变，破坏实验① 直接绿了）。记次数就能如实反映增长，且仍然**不含行号**——
 * 行号会随无关改动漂移，导致门禁频繁误报。
 */
const counts = new Map();

for (const key of found) counts.set(key, (counts.get(key) || 0) + 1);

const total = found.length;

if (stats)
{
    console.log(`纯数据类名单（来自 ${SCHEMA_FILE}）：${PURE_DATA.size} 个`);
    console.log(`  ${[...PURE_DATA].sort().join('、')}`);
    console.log(`\n扫描范围：${SCAN_DIRS.join('、')}（无整包豁免；math 的数值 / 几何 class 已在 issue #134 阶段 C 删完）`);

    const byArea = new Map();

    for (const key of found)
    {
        // `packages/xxx/...` 取到包名（示例现在也在 `packages/feng3d/examples` 下）
        const parts = key.split('/');
        const area = parts[0] === 'packages' ? parts.slice(0, 2).join('/') : parts[0];

        byArea.set(area, (byArea.get(area) || 0) + 1);
    }

    console.log(`\n命中 ${total} 处（可执行代码） / ${counts.size} 个「文件::类型」组合：`);
    [...byArea].sort().forEach(([area, n]) => console.log(`  ${area}: ${n} 处`));
    process.exit(0);
}

if (list)
{
    [...counts].sort((a, b) => a[0].localeCompare(b[0])).forEach(([key, n]) => console.log(`  ${key}  ×${n}`));
    console.log(`\n共 ${counts.size} 个「文件::类型」组合、${total} 处`);
    process.exit(0);
}

if (update)
{
    const baseline = {
        note: 'R3（纯数据声明式，issue #353）的存量基线：对纯数据类使用 `new` 的位置与次数。**基线已归零（entries 为空）**，新增即失败。键是「相对路径::类型名」，值是出现次数——刻意不含行号（行号会随无关改动漂移，导致门禁频繁误报），但保留次数（否则同文件同类型新增第二处会被漏掉）。纯数据类名单由 scripts/gen-objectview-schema.mjs 的产物（dataTypeSchema.ts 顶层键）给出。issue #134 阶段 C 收尾时已收回两处 math 豁免（`@feng3d/math` 的同名 class 与 `packages/math` 包内——那些 class 已全部删除），并按实测把基线从 13 处收紧到 1 处；R3 收尾时最后 1 处（cornell）经核实是「本地 class 与纯数据类同名」的假阳性，已用重命名消除，基线清零。',
        entries: Object.fromEntries([...counts].sort((a, b) => a[0].localeCompare(b[0]))),
    };

    writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 4)}\n`, 'utf8');
    console.log(`✅ 已写入基线（${Object.keys(baseline.entries).length} 个组合、${total} 处）`);
    process.exit(0);
}

let baseline;

try
{
    baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
}
catch
{
    console.error(`❌ 读不到基线 ${relOf(BASELINE)}：先跑一次 --update 并提交进仓库`);
    process.exit(1);
}

const known = baseline.entries ?? {};
const increased = [];
const decreased = [];

for (const [key, n] of counts)
{
    const before = known[key] ?? 0;

    if (n > before) increased.push({ key, before, after: n });
}

for (const [key, before] of Object.entries(known))
{
    const after = counts.get(key) ?? 0;

    if (after < before) decreased.push({ key, before, after });
}

const knownTotal = Object.values(known).reduce((a, b) => a + b, 0);

if (increased.length > 0)
{
    const addCount = increased.reduce((a, v) => a + (v.after - v.before), 0);

    console.error(`❌ 新增了对纯数据类的 \`new\`（R3）：${addCount} 处，涉及 ${increased.length} 个位置`);
    increased.forEach((v) => console.error(`  + ${v.key}  ${v.before} → ${v.after} 次`));
    console.error('\n修法：改成 `__type__` 字面量声明（AGENTS.md §2 / §11），把构造交给 logic 工厂。');
    console.error('     例：new CubeGeometry() → { __type__: \'CubeGeometry\' }');
    process.exit(1);
}

if (knownTotal === 0 && total === 0)
{
    console.log('✅ R3 纯数据声明式：全仓无对纯数据类的 `new`（基线 entries 为空，新增即失败）');
}
else
{
    console.log(`✅ R3 纯数据声明式：无新增命令式构造（存量 ${knownTotal} 处已冻结在基线，当前 ${total} 处）`);
}

if (decreased.length > 0)
{
    const goneCount = decreased.reduce((a, v) => a + (v.before - v.after), 0);

    console.log(`   （有 ${goneCount} 处存量已被清理，可以跑 --update 收紧基线：${decreased.slice(0, 5).map((v) => v.key).join('、')}${decreased.length > 5 ? ' …' : ''}）`);
}
