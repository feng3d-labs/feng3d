import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { checkStatusLabels } from '../check-doc-status-labels.mjs';
import {
    collectLayerViolations,
    diffAgainstBaseline,
} from '../check-layer-direction.mjs';
import { judgeLayerDeps } from '../check-layer-deps.mjs';
import { collectModuleSpecifiers, judgePureModules } from '../check-pure-modules.mjs';

/**
 * R1 / R13 / R11 门禁脚本的**判据层**回归（issue #652）。
 *
 * 这些脚本此前都是「模块顶层直接执行 + process.exit」，`scripts/test/` 连 import 都做不到，
 * 判据正确性只能靠「在真仓库上跑一遍 exit 0」——判据漏报时真仓库当然也是 exit 0，
 * 恰好发现不了（issue #652 的实测就是 R2 判据被改坏后两条门禁静默全绿）。
 *
 * 本批给 4 个脚本加入口守卫并导出判据函数：
 *   - `check-layer-direction.mjs`（R1 依赖方向 + 基线冻结）
 *   - `check-layer-deps.mjs`（R1 地基白名单 / 反向成环）
 *   - `check-pure-modules.mjs`（R13 纯函数层）
 *   - `check-doc-status-labels.mjs`（R11 文档现状标签）
 *
 * 这里直接 import 判据函数、喂正/反例；「判据命中 → 真的 exit 1」的接线由同目录
 * `gateExitCodes.spec.ts` 用真实子进程守。两者互补：单测便宜、覆盖分支多；
 * 退出码用例证明判据结果真的接到了 process.exit（不会被改成「只打印」而静默通过）。
 */

/** 在临时仓库里跑一段断言，结束后必删目录。 */
function withTempRepo(fn: (root: string) => void)
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-gate-unit-'));

    try
    {
        fn(root);
    }
    finally
    {
        rmSync(root, { recursive: true, force: true });
    }
}

/**
 * 在临时仓库根下写文件（自动建父目录）。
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

const LEVELS = new Map<string, number>([
    ['@feng3d/math', 0],
    ['@feng3d/webgpu', 1],
    ['feng3d', 3],
    ['@feng3d/objectview', 5],
]);

describe('R1 依赖方向判据（check-layer-direction）', () =>
{
    it('★ 下层依赖上层 → 报出「下层 -> 上层」', () =>
    {
        const packages = new Map([['@feng3d/math', { deps: ['feng3d'] }]]);
        const { violations, unclassified } = collectLayerViolations(packages, LEVELS);

        expect(violations).toEqual(['@feng3d/math -> feng3d']);
        expect(unclassified).toEqual([]);
    });

    it('上层依赖下层 → 不报（这是唯一允许的方向）', () =>
    {
        const packages = new Map([
            ['feng3d', { deps: ['@feng3d/math', '@feng3d/webgpu'] }],
            ['@feng3d/objectview', { deps: ['feng3d'] }],
        ]);

        expect(collectLayerViolations(packages, LEVELS).violations).toEqual([]);
    });

    it('第三方 / 未登记层级的依赖 → 不参与 R1 判据', () =>
    {
        const packages = new Map([['feng3d', { deps: ['typescript', '@feng3d/unknown'] }]]);

        expect(collectLayerViolations(packages, LEVELS).violations).toEqual([]);
    });

    it('★ 未在 LAYERS 登记的 workspace 包 → 单独报出（不静默跳过）', () =>
    {
        const packages = new Map([['@feng3d/newpkg', { deps: [] }]]);
        const { unclassified } = collectLayerViolations(packages, LEVELS);

        expect(unclassified).toEqual(['@feng3d/newpkg']);
    });

    it('多个违规按字典序排序（输出稳定，不受目录读取顺序影响）', () =>
    {
        const packages = new Map([
            ['feng3d', { deps: ['@feng3d/objectview'] }],
            ['@feng3d/math', { deps: ['@feng3d/objectview', 'feng3d'] }],
        ]);

        expect(collectLayerViolations(packages, LEVELS).violations).toEqual([
            '@feng3d/math -> @feng3d/objectview',
            '@feng3d/math -> feng3d',
            'feng3d -> @feng3d/objectview',
        ]);
    });

    it('★ 基线冻结语义：已登记的存量不算新增，未登记的那条才算', () =>
    {
        const violations = ['@feng3d/assets -> @feng3d/objectview', 'feng3d -> @feng3d/assets'];
        const baseline = ['@feng3d/assets -> @feng3d/objectview'];

        expect(diffAgainstBaseline(violations, baseline)).toEqual({
            added: ['feng3d -> @feng3d/assets'],
            fixed: [],
        });
    });

    it('基线里有、实测已消失 → 记为 fixed（收紧基线用；不能当作新增）', () =>
    {
        const { added, fixed } = diffAgainstBaseline([], ['feng3d -> @feng3d/assets']);

        expect(added).toEqual([]);
        expect(fixed).toEqual(['feng3d -> @feng3d/assets']);
    });
});

describe('R1 地基白名单判据（check-layer-deps）', () =>
{
    /** 一份结构正确的（干净的）分层输入 */
    function cleanPackages()
    {
        return new Map<string, { dependencies?: Record<string, string> }>([
            ['packages/math', { dependencies: {} }],
            ['packages/reactivity', { dependencies: {} }],
            ['packages/feng3d', { dependencies: { '@feng3d/math': '*' } }],
            ['packages/particlesystem', { dependencies: { feng3d: '*' } }],
            ['packages/terrain', { dependencies: { feng3d: '*' } }],
            ['packages/ui', { dependencies: { feng3d: '*' } }],
            ['packages/cannon-plugin', { dependencies: { feng3d: '*' } }],
        ]);
    }

    it('干净的依赖图 → 无问题', () =>
    {
        expect(judgeLayerDeps({ packages: cleanPackages(), feng3dDeps: ['@feng3d/math'] })).toEqual([]);
    });

    it('★ math 依赖上层包 @feng3d/objectview → 报分层倒置（issue #87 的原始形态）', () =>
    {
        const packages = cleanPackages();

        packages.set('packages/math', { dependencies: { '@feng3d/objectview': '*' } });

        const problems = judgeLayerDeps({ packages, feng3dDeps: ['@feng3d/math'] });

        expect(problems.length).toBe(1);
        expect(problems[0]).toContain('packages/math 依赖了未登记的上层包：@feng3d/objectview');
    });

    it('白名单内登记过的依赖 → 放行（判据看的是清单，不是「有没有 @feng3d 依赖」）', () =>
    {
        const layer0 = [{ pkg: 'packages/math', allowed: ['@feng3d/polyfill'], reason: '测试替身' }];
        const packages = cleanPackages();

        packages.set('packages/math', { dependencies: { '@feng3d/polyfill': '*' } });

        expect(judgeLayerDeps({ packages, feng3dDeps: [], layer0, upperExtensions: [] })).toEqual([]);
    });

    it('★ feng3d 反向依赖上层扩展 → 报成环（issue #86）', () =>
    {
        const problems = judgeLayerDeps({
            packages: cleanPackages(),
            feng3dDeps: ['@feng3d/terrain'],
        });

        expect(problems.some((p) => p.includes('packages/feng3d 依赖了上层扩展 @feng3d/terrain'))).toBe(true);
    });

    it('★ 上层扩展源码 import feng3d 却没声明依赖 → 报出', () =>
    {
        const packages = cleanPackages();

        packages.set('packages/terrain', { dependencies: {} });

        const problems = judgeLayerDeps({ packages, feng3dDeps: [] });

        expect(problems.length).toBe(1);
        expect(problems[0]).toContain('packages/terrain 源码 import');
    });

    it('★ 判据缺少输入（包不存在）→ 报问题，而不是静默通过', () =>
    {
        const packages = cleanPackages();

        packages.delete('packages/math');

        const problems = judgeLayerDeps({ packages, feng3dDeps: [] });

        expect(problems.some((p) => p.includes('读不到 packages/math/package.json'))).toBe(true);
    });
});

describe('R13 纯函数层判据（check-pure-modules）', () =>
{
    const FORBIDDEN = { '@feng3d/reactivity': '响应式运行时' };

    /** 解析一段源码并取模块说明符 */
    function specifiersOf(code: string)
    {
        return collectModuleSpecifiers(ts.createSourceFile('probe.ts', code, ts.ScriptTarget.Latest, true))
            .map((s) => s.specifier);
    }

    it('★ 五类模块说明符都要收集到（静态 import / export-from / import= / 动态 import / require）', () =>
    {
        const code = [
            "import { reactive } from '@feng3d/reactivity';",
            "export * from '@feng3d/objectview';",
            "import fs = require('node:fs');",
            "const lazy = import('@feng3d/webgpu');",
            "const legacy = require('feng3d');",
            '',
        ].join('\n');

        expect(specifiersOf(code)).toEqual([
            '@feng3d/reactivity',
            '@feng3d/objectview',
            'node:fs',
            '@feng3d/webgpu',
            'feng3d',
        ]);
    });

    it('★ 登记项 import 了禁用依赖 → 命中并带文件 / 行号 / 理由', () =>
    {
        withTempRepo((root) =>
        {
            writeFile(root, 'packages/math/src/a.ts', [
                '// 注释行不算模块说明符',
                "import { reactive } from '@feng3d/reactivity';",
                '',
            ].join('\n'));

            const result = judgePureModules({
                config: { forbidden: FORBIDDEN, modules: { 'packages/math': '纯数值层' } },
                root,
            });

            expect(result.hits).toEqual([{
                file: 'packages/math/src/a.ts',
                line: 2,
                specifier: '@feng3d/reactivity',
                reason: '响应式运行时',
            }]);
            expect(result.configProblems).toEqual([]);
            expect(result.scannedFiles).toBe(1);
        });
    });

    it('干净模块 → 无命中（不误报）', () =>
    {
        withTempRepo((root) =>
        {
            writeFile(root, 'packages/math/src/a.ts', "import { add } from './add';\n\nexport const x = add(1, 2);\n");

            const result = judgePureModules({
                config: { forbidden: FORBIDDEN, modules: { 'packages/math': '纯数值层' } },
                root,
            });

            expect(result.hits).toEqual([]);
            expect(result.configProblems).toEqual([]);
        });
    });

    it('动态 import 与 require 同样命中（不能只判静态 import）', () =>
    {
        withTempRepo((root) =>
        {
            writeFile(root, 'packages/math/src/a.ts', [
                "export const a = import('@feng3d/reactivity');",
                "export const b = require('@feng3d/reactivity');",
                '',
            ].join('\n'));

            const result = judgePureModules({
                config: { forbidden: FORBIDDEN, modules: { 'packages/math': '纯数值层' } },
                root,
            });

            expect(result.hits.map((h) => h.line)).toEqual([1, 2]);
        });
    });

    it('★ 清单登记项不存在 → 报清单腐化（反向校验不能失效）', () =>
    {
        withTempRepo((root) =>
        {
            const result = judgePureModules({
                config: { forbidden: FORBIDDEN, modules: { 'packages/not-exist': '过期条目' } },
                root,
            });

            expect(result.hits).toEqual([]);
            expect(result.configProblems.length).toBe(1);
            expect(result.configProblems[0]).toContain('登记项不存在：packages/not-exist');
        });
    });

    it('登记项下没有 .ts → 报清单腐化（空目录不算通过）', () =>
    {
        withTempRepo((root) =>
        {
            writeFile(root, 'packages/math/README.md', '# 空目录\n');

            const result = judgePureModules({
                config: { forbidden: FORBIDDEN, modules: { 'packages/math': '空登记项' } },
                root,
            });

            expect(result.configProblems).toEqual(['登记项下没有任何 .ts：packages/math']);
        });
    });

    it('.spec.ts / .d.ts 不参与扫描（测试与类型声明不是纯函数层源码）', () =>
    {
        withTempRepo((root) =>
        {
            writeFile(root, 'packages/math/src/a.spec.ts', "import { reactive } from '@feng3d/reactivity';\n");
            writeFile(root, 'packages/math/src/a.d.ts', "import { reactive } from '@feng3d/reactivity';\n");
            writeFile(root, 'packages/math/src/a.ts', 'export const x = 1;\n');

            const result = judgePureModules({
                config: { forbidden: FORBIDDEN, modules: { 'packages/math': '纯数值层' } },
                root,
            });

            expect(result.hits).toEqual([]);
            expect(result.scannedFiles).toBe(1);
        });
    });
});

describe('R11 文档现状标签判据（check-doc-status-labels）', () =>
{
    it('每章都有合法标签 → 无问题', () =>
    {
        const text = [
            '# 设计文档',
            '',
            '## 一、总览',
            '> 现状：✅ 已落地（issue #78）',
            '',
            '## 二、部分落地',
            '> 现状：🔶 部分（证据：scripts/check-doc-status-labels.mjs）',
            '',
        ].join('\n');
        const result = checkStatusLabels(text);

        expect(result.problems).toEqual([]);
        expect(result.chapters).toBe(2);
        expect(result.labeled).toBe(2);
    });

    it('★ 章节缺标签 → 报出（这是 R11 的主判据）', () =>
    {
        const result = checkStatusLabels('## 一、总览\n\n正文\n');

        expect(result.problems.length).toBe(1);
        expect(result.problems[0]).toContain('缺少 `> 现状：` 标签');
    });

    it('★ 标签缺状态符号（✅ / 🔶 / ⬜）→ 报出', () =>
    {
        const result = checkStatusLabels('## 一、总览\n> 现状：已落地（issue #78）\n');

        expect(result.problems.some((p) => p.includes('缺少状态符号'))).toBe(true);
    });

    it('★ 标签没有写证据（无括号说明）→ 报出', () =>
    {
        const result = checkStatusLabels('## 一、总览\n> 现状：✅ 已落地\n');

        expect(result.problems.some((p) => p.includes('没有写证据'))).toBe(true);
    });

    it('标签必须紧跟在标题后 3 行内（隔太远不算标注）', () =>
    {
        const result = checkStatusLabels([
            '## 一、总览',
            '',
            '',
            '',
            '> 现状：✅ 已落地（issue #78）',
            '',
        ].join('\n'));

        expect(result.problems.some((p) => p.includes('缺少 `> 现状：` 标签'))).toBe(true);
    });

    it('★ 全文没有 `## ` 章节 → 报出（否则判据在空文档上静默通过）', () =>
    {
        const result = checkStatusLabels('# 只有一级标题\n');

        expect(result.chapters).toBe(0);
        expect(result.problems.some((p) => p.includes('没有解析到任何 `## ` 章节'))).toBe(true);
    });

    it('`### ` 三级标题不参与判据（只判 `## ` 章节）', () =>
    {
        const result = checkStatusLabels('## 一、总览\n> 现状：✅ 已落地（issue #78）\n\n### 子节\n');

        expect(result.problems).toEqual([]);
        expect(result.chapters).toBe(1);
    });
});
