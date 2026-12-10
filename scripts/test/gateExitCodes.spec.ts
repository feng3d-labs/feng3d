import { spawnSync } from 'node:child_process';
import { closeSync, cpSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 门禁脚本的「退出码」回归（issue #652 · 做法 4）。
 *
 * test/ 下此前没有「临时仓库 + spawnSync 断言退出码」的用例：判据层的纯函数单测
 * （test/r2ModuleScope.spec.ts）与脚本内的合成样例自检都**不经过 process.exit**，
 * 于是「判据命中 → 真的 exit 1」这条接线只能靠人读代码。
 *
 * 本文件在 mkdtempSync 造的临时仓库里铺最小环境，用真实子进程跑完整脚本，断言：
 *   - 违规源码 → 退出码 1（判据命中后确实 exit）；
 *   - 干净源码 → 退出码 0（不误报）；
 *   - `--strict` 与默认模式的差异（默认只报告、退出码 0）——正是 CI 用的那条分支。
 *
 * 第二批（issue #652 本批）补 R1（`check-layer-direction` / `check-layer-deps`）、
 * R13（`check-pure-modules`）、R11（`check-doc-status-labels`）四个脚本的退出码：
 * 它们此前连入口守卫都没有（模块顶层直接执行），测试无法 import，只能靠人工在真仓库跑一遍。
 * 判据函数本身的单测在同目录 `gateCriteriaUnits.spec.ts`——两者一起才算「判据说错了会红」。
 *
 * 判据一旦被改坏（漏报），「违规 → 退出码 1」会先变红：这就是做法 4 想要的破坏性哨兵。
 *
 * 临时仓库要铺的启动前置（与判据无关）：
 *   - `ENTRY_FILES` 里的 3 个应用入口必须存在（R2 两条脚本的 `missingEntryFiles` 反向校验）；
 *   - `check-module-side-effects.mjs` 的名单一致性断言要读两份**对侧名单文件**
 *     （规则层 `CACHE_CONSTRUCTORS` 与编辑器侧 `MUTABLE_MODULE_CACHE`），原样复制以保持名单同步；
 *   - 脚本各读一份存量基线，写空基线即可（本批测的是「基线外新增」这条判据）。
 */

const REPO = process.cwd();

/** R2 两条脚本的入口反向校验：scripts/r2-module-scope.mjs 的 ENTRY_FILES 全都要存在 */
const ENTRY_STUBS = [
    'packages/reactivity/examples/index.ts',
    'packages/webgpu/examples/index.ts',
    'packages/editor/src/vue-app/main.ts',
];

/**
 * check-module-side-effects.mjs 名单一致性断言要读的两份对侧文件。
 *
 * 原样复制（而不是在测试里再写一份名单）是刻意的：测试不能变成「第四份名单」——
 * 真实仓库改了名单，这里跟着变，否则 #652 做法 5 想防的名单漂移会从后门回来。
 */
const CACHE_LIST_PEERS = [
    'packages/eslint-plugin-feng3d/src/rules/no-module-side-effect.ts',
    'scripts/check-editor-module-effects.mjs',
];

/** 各脚本自带的存量基线（空 = 没有任何登记在册的存量） */
const BASELINES: Record<string, string> = {
    'scripts/toplevel-new-baseline.json': '{\n    "entries": []\n}\n',
    'scripts/math-no-class-baseline.json': '{\n    "entries": {}\n}\n',
};

/**
 * 在临时仓库根下写一个文件（自动建父目录）。
 *
 * @param root 临时仓库根
 * @param rel 相对仓库根路径
 * @param content 文件内容
 */
function writeFile(root: string, rel: string, content: string)
{
    const full = join(root, rel);

    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
}

/**
 * 造一个最小的 workspace 包 `package.json` 内容。
 *
 * @param name 包名
 * @param dependencies 依赖表
 * @returns JSON 文本
 */
function packageJson(name: string, dependencies: Record<string, string> = {})
{
    return `${JSON.stringify({ name, dependencies }, null, 4)}\n`;
}

/**
 * 造一个最小临时仓库，跑指定门禁脚本，返回退出码与输出。
 *
 * 子进程输出**重定向到临时文件**（而不是 `stdio: 'pipe'` + `encoding`）：两者语义等价，
 * 但 pipe 在受限环境（禁止命名管道的沙箱）会直接 `spawn EPERM`，整套门禁测试都无法运行。
 *
 * @param script scripts/ 下的脚本名
 * @param options.files 额外铺的源码文件（相对仓库根 → 内容）
 * @param options.args 传给脚本的参数
 * @param options.peers 是否复制名单一致性判据要读的对侧文件
 * @returns 退出码与合并后的输出
 */
function runGate(script: string, options: { files?: Record<string, string>; args?: string[]; peers?: boolean } = {})
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-gate-exit-'));
    const outFile = join(root, '__stdout.log');
    const errFile = join(root, '__stderr.log');

    try
    {
        for (const rel of ENTRY_STUBS) writeFile(root, rel, '');

        for (const [rel, content] of Object.entries({ ...BASELINES, ...(options.files ?? {}) })) writeFile(root, rel, content);

        if (options.peers)
        {
            for (const rel of CACHE_LIST_PEERS)
            {
                const dest = join(root, rel);

                mkdirSync(dirname(dest), { recursive: true });
                cpSync(join(REPO, rel), dest);
            }
        }

        const out = openSync(outFile, 'w');
        const err = openSync(errFile, 'w');
        let result;

        try
        {
            result = spawnSync(process.execPath, [join(REPO, 'scripts', script), ...(options.args ?? [])], {
                cwd: root,
                stdio: ['ignore', out, err],
            });
        }
        finally
        {
            closeSync(out);
            closeSync(err);
        }

        return { status: result.status, stdout: readFileSync(outFile, 'utf8'), stderr: readFileSync(errFile, 'utf8') };
    }
    finally
    {
        rmSync(root, { recursive: true, force: true });
    }
}

describe('check-module-side-effects.mjs 的退出码（R2 缓存容器）', () =>
{
    it('模块级缓存 new Map() → --strict 退出码 1 且报「基线外的违规」', () =>
    {
        const result = runGate('check-module-side-effects.mjs', {
            files: { 'packages/probe.ts': 'export const cache = new Map<string, number>();\n' },
            args: ['--strict'],
            peers: true,
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('模块级副作用');
        expect(result.stderr).toContain('Map');
    }, 30000);

    it('同样的违规在默认模式只报告、退出码 0（--strict 才是 CI 判据）', () =>
    {
        const result = runGate('check-module-side-effects.mjs', {
            files: { 'packages/probe.ts': 'export const cache = new Map<string, number>();\n' },
            peers: true,
        });

        expect(result.status).toBe(0);
        expect(result.stderr).toContain('模块级副作用');
    }, 30000);

    it('函数体内的 new Map() → --strict 退出码 0（不误报）', () =>
    {
        const result = runGate('check-module-side-effects.mjs', {
            files: { 'packages/probe.ts': 'export function make()\n{\n    return new Map<string, number>();\n}\n' },
            args: ['--strict'],
            peers: true,
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('模块级副作用检查通过');
    }, 30000);
});

describe('check-toplevel-new.mjs 的退出码（R2 其余模块级 new 的存量冻结）', () =>
{
    it('模块级 new Wrapper() → 退出码 1 且报「新增了模块级 new」', () =>
    {
        const result = runGate('check-toplevel-new.mjs', {
            files: { 'packages/probe.ts': 'export const w = new Wrapper();\n' },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('新增了模块级');
    }, 30000);

    it('函数体内的 new Wrapper() → 退出码 0（不误报）', () =>
    {
        const result = runGate('check-toplevel-new.mjs', {
            files: { 'packages/probe.ts': 'export function make() { return new Wrapper(); }\n' },
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('存量未增长');
    }, 30000);
});

describe('check-math-no-class.mjs 的退出码（math 去 class）', () =>
{
    it('新增 export class Vector3 → 退出码 1 且报「新增了目标类型的 export class」', () =>
    {
        const result = runGate('check-math-no-class.mjs', {
            files: { 'packages/math/src/probe.ts': 'export class Vector3 {}\n' },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('新增了目标类型的');
    }, 30000);

    it('没有 export class → 退出码 0（不误报）', () =>
    {
        const result = runGate('check-math-no-class.mjs', {
            files: { 'packages/math/src/probe.ts': 'export const identity = 1;\n' },
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('无新增 class');
    }, 30000);

    it('名单外新增 export class → 退出码 1（全树归零终态）', () =>
    {
        const result = runGate('check-math-no-class.mjs', {
            files: { 'packages/math/src/probe.ts': 'export class UnlistedProbe {}\n' },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('全树仍有 1 个');
    }, 30000);
});

/** R1 依赖方向用例的干净底稿：math（Layer 0）← feng3d（Layer 3），基线为空 */
const LAYER_DIRECTION_CLEAN: Record<string, string> = {
    'packages/math/package.json': packageJson('@feng3d/math'),
    'packages/feng3d/package.json': packageJson('feng3d', { '@feng3d/math': '*' }),
    'scripts/layer-direction-baseline.json': '{\n    "violations": []\n}\n',
};

describe('check-layer-direction.mjs 的退出码（R1 依赖方向 + 基线冻结）', () =>
{
    it('合法的向下依赖 → 退出码 0', () =>
    {
        const result = runGate('check-layer-direction.mjs', { files: LAYER_DIRECTION_CLEAN });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('依赖方向检查通过');
    }, 30000);

    it('★ 底层依赖上层（webgpu 依赖 feng3d）→ 退出码 1 且报出「下层 -> 上层」', () =>
    {
        const result = runGate('check-layer-direction.mjs', {
            files: {
                ...LAYER_DIRECTION_CLEAN,
                'packages/webgpu/package.json': packageJson('@feng3d/webgpu', { feng3d: '*' }),
            },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('新增跨层（向上）依赖');
        expect(result.stderr).toContain('@feng3d/webgpu -> feng3d');
    }, 30000);

    it('★ 未登记层级的 workspace 包 → 退出码 1（不能静默跳过新包）', () =>
    {
        const result = runGate('check-layer-direction.mjs', {
            files: {
                ...LAYER_DIRECTION_CLEAN,
                'packages/newpkg/package.json': packageJson('@feng3d/newpkg'),
            },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('未在 LAYERS 里登记层级');
        expect(result.stderr).toContain('@feng3d/newpkg');
    }, 30000);

    it('package.json 存在却解析失败 → 退出码 1（不能静默 continue）', () =>
    {
        const result = runGate('check-layer-direction.mjs', {
            files: {
                ...LAYER_DIRECTION_CLEAN,
                'packages/broken/package.json': '{ 不是合法 JSON',
            },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('解析失败');
    }, 30000);
});

/** R1 地基白名单用例的干净底稿：Layer 0 两个包无 @feng3d 依赖，上层扩展都声明 feng3d */
const LAYER_DEPS_CLEAN: Record<string, string> = {
    'packages/math/package.json': packageJson('@feng3d/math'),
    'packages/reactivity/package.json': packageJson('@feng3d/reactivity'),
    'packages/feng3d/package.json': packageJson('feng3d', { '@feng3d/math': '*' }),
    'packages/particlesystem/package.json': packageJson('@feng3d/particlesystem', { feng3d: '*' }),
    'packages/terrain/package.json': packageJson('@feng3d/terrain', { feng3d: '*' }),
    'packages/ui/package.json': packageJson('@feng3d/ui', { feng3d: '*' }),
    'packages/cannon-plugin/package.json': packageJson('@feng3d/cannon-plugin', { feng3d: '*' }),
};

describe('check-layer-deps.mjs 的退出码（R1 地基白名单 / 反向成环）', () =>
{
    it('合法的分层依赖图 → 退出码 0', () =>
    {
        const result = runGate('check-layer-deps.mjs', { files: LAYER_DEPS_CLEAN });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('分层依赖检查通过');
    }, 30000);

    it('★ math 依赖 @feng3d/objectview → 退出码 1 且报「分层倒置」', () =>
    {
        const result = runGate('check-layer-deps.mjs', {
            files: {
                ...LAYER_DEPS_CLEAN,
                'packages/math/package.json': packageJson('@feng3d/math', { '@feng3d/objectview': '*' }),
            },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('分层倒置');
        expect(result.stderr).toContain('@feng3d/objectview');
    }, 30000);

    it('★ feng3d 反向依赖上层扩展 → 退出码 1 且报「成环」', () =>
    {
        const result = runGate('check-layer-deps.mjs', {
            files: {
                ...LAYER_DEPS_CLEAN,
                'packages/feng3d/package.json': packageJson('feng3d', {
                    '@feng3d/math': '*',
                    '@feng3d/terrain': '*',
                }),
            },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('成环');
        expect(result.stderr).toContain('@feng3d/terrain');
    }, 30000);

    it('★ 上层扩展没有声明 feng3d 依赖 → 退出码 1', () =>
    {
        const result = runGate('check-layer-deps.mjs', {
            files: {
                ...LAYER_DEPS_CLEAN,
                'packages/terrain/package.json': packageJson('@feng3d/terrain'),
            },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('没声明该依赖');
    }, 30000);
});

/** R13 纯函数层用例的干净底稿：登记 packages/math，禁用响应式运行时 */
const PURE_MODULES_CLEAN: Record<string, string> = {
    'scripts/pure-modules.json': `${JSON.stringify({
        forbidden: { '@feng3d/reactivity': '响应式运行时' },
        modules: { 'packages/math': '纯数值 / 几何运算层' },
    }, null, 4)}\n`,
    'packages/math/src/a.ts': 'export const identity = 1;\n',
};

describe('check-pure-modules.mjs 的退出码（R13 纯函数层）', () =>
{
    it('登记项没有依赖禁用清单 → 退出码 0', () =>
    {
        const result = runGate('check-pure-modules.mjs', { files: PURE_MODULES_CLEAN });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('R13 纯函数层');
    }, 30000);

    it('★ 纯函数模块 import @feng3d/reactivity → 退出码 1 且指出文件与说明符', () =>
    {
        const result = runGate('check-pure-modules.mjs', {
            files: {
                ...PURE_MODULES_CLEAN,
                'packages/math/src/a.ts': "import { reactive } from '@feng3d/reactivity';\n",
            },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("不得 import '@feng3d/reactivity'");
        expect(result.stderr).toContain('packages/math/src/a.ts');
    }, 30000);

    it('★ 清单登记项不存在 → 退出码 1（清单腐化不能静默通过）', () =>
    {
        const result = runGate('check-pure-modules.mjs', {
            files: {
                ...PURE_MODULES_CLEAN,
                'scripts/pure-modules.json': `${JSON.stringify({
                    forbidden: { '@feng3d/reactivity': '响应式运行时' },
                    modules: { 'packages/not-exist': '过期条目' },
                }, null, 4)}\n`,
            },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('登记项不存在');
    }, 30000);
});

/** R11 文档现状标签用例的干净底稿：一章一条合法标签 */
const DOC_STATUS_CLEAN: Record<string, string> = {
    'FRAMEWORK_DESIGN.md': [
        '# 框架设计',
        '',
        '## 一、总览',
        '> 现状：✅ 已落地（issue #78）',
        '',
    ].join('\n'),
};

describe('check-doc-status-labels.mjs 的退出码（R11 文档现状标签）', () =>
{
    it('每章都有带证据的标签 → 退出码 0', () =>
    {
        const result = runGate('check-doc-status-labels.mjs', { files: DOC_STATUS_CLEAN });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('现状标签校验通过');
    }, 30000);

    it('★ 章节缺 > 现状： 标签 → 退出码 1', () =>
    {
        const result = runGate('check-doc-status-labels.mjs', {
            files: { 'FRAMEWORK_DESIGN.md': '## 一、总览\n\n正文\n' },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('缺少 `> 现状：` 标签');
    }, 30000);

    it('★ 全文没有 `## ` 章节 → 退出码 1（空文档不能静默通过）', () =>
    {
        const result = runGate('check-doc-status-labels.mjs', {
            files: { 'FRAMEWORK_DESIGN.md': '# 只有一级标题\n' },
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('没有解析到任何 `## ` 章节');
    }, 30000);
});
