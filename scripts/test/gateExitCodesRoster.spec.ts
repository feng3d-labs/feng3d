import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 「名单 / 统计」类门禁的退出码回归（issue #652 · 第四批 · 做法 4）。
 *
 * ## 为什么挑这三个
 *
 * 这三条脚本的判据不是 AST，而是**别人会随手改的清单与数字**——正是 issue #652 说的
 * 「多处名单 / 常量漂移」（#606 / #647 反复踩的那条）在门禁脚本上的同型风险：
 *
 * | 脚本 | 判据形态 | 漂移的样子 |
 * |---|---|---|
 * | `check-e2e-thresholds.mjs`（R8） | 4 份 playwright 配置里的**放宽项数量上限 + 中文理由** | 有人悄悄放宽第 6 处、或把全局默认从 0.01 抬上去 |
 * | `check-doc-workflow-refs.mjs` | 文档里的 `ci.yml:NN` 行号引用、§2.1 步骤表、`gates:host` / `prelint:ci` 的**条数断言** | 文档说 15 条、`package.json` 实际 16 条；行号漂一格指到空行 |
 * | `check-examples-imports.mjs` | 示例站点的**入口页 → 脚本入口 → esbuild 全量解析** | 扫描根被改名 / 传错 `--dir`，`problems` 与 `entries` 同时为空 → 静默全绿 |
 *
 * 三者都从 `process.cwd()`（或 `--dir`）取扫描根，合成仓库 + 真实子进程即可驱动。
 *
 * `check-doc-workflow-refs.mjs` 自己带两条「空转自证」（行号引用 ≥ 10、§2.1 步骤 ≥ 15），
 * 本文件连**自证本身**也写用例：把那两条的输入造小，脚本必须变红，而不是平凡通过。
 */

const REPO = process.cwd();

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
 * 造一个最小临时仓库，用真实脚本跑一次，返回退出码与输出。
 *
 * @param script scripts/ 下的脚本名
 * @param files 合成仓库的文件（相对仓库根 → 内容）
 * @returns 退出码、stdout、stderr
 */
function runGate(script: string, files: Record<string, string>)
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-gate-exit-'));
    const outFile = join(root, '__stdout.log');
    const errFile = join(root, '__stderr.log');

    try
    {
        for (const [rel, content] of Object.entries(files)) writeFile(root, rel, content);

        const out = openSync(outFile, 'w');
        const err = openSync(errFile, 'w');
        let result;

        try
        {
            result = spawnSync(process.execPath, [join(REPO, 'scripts', script)], {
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
        // Windows 上子进程刚退出时目录句柄可能还挂着（EBUSY），重试几次再放弃：
        // 否则「用例断言全对、却死在清理上」，是纯粹的假红。
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

/**
 * 造一份 `e2e/examples.config.ts`（主集）。
 *
 * @param overrides 额外的 `projects` 条目行（每项两行：中文理由 + 阈值）
 * @returns 配置文件文本
 */
function examplesConfig(overrides: string[] = [])
{
    return [
        "import { defineConfig } from '@playwright/test';",
        '',
        'export default defineConfig({',
        '    expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01 } },',
        ...overrides,
        '});',
        '',
    ].join('\n');
}

/** 虚拟几何示例套件清单（#1063）：至少登记一个页面，且阈值走默认口径 */
function virtualMeshConfig(overrides: string[] = [])
{
    return [
        'export const VIRTUAL_MESH_PAGES: readonly VirtualMeshPageSpec[] = [',
        ...(overrides.length > 0 ? overrides : [
            "    { name: 'VirtualMeshDemo', maxDiffPixelRatio: 0.01 },",
        ]),
        '];',
        '',
    ].join('\n');
}

/** R8 阈值门禁的干净底稿：全局默认 0.01、三套配置都没有放宽项 */
const E2E_CLEAN: Record<string, string> = {
    'e2e/examples.config.ts': examplesConfig(),
    'e2e/webgpuExamples.config.ts': examplesConfig(),
    'e2e/virtualMesh.config.ts': virtualMeshConfig(),
    'playwright.config.ts': 'export default { expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01 } } };\n',
    'e2e/playwright.webgpu-examples.config.ts': 'export default { expect: { toHaveScreenshot: { maxDiffPixels: 0 } } };\n',
};

describe('check-e2e-thresholds.mjs 的退出码（R8 视觉回归阈值防漂移）', () =>
{
    it('全局默认 0.01、无放宽项 → 退出码 0', () =>
    {
        const result = runGate('check-e2e-thresholds.mjs', E2E_CLEAN);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('R8 视觉回归阈值门禁通过');
    }, 30000);

    it('允许范围内的放宽项（带中文理由）→ 退出码 0（不误报）', () =>
    {
        const result = runGate('check-e2e-thresholds.mjs', {
            ...E2E_CLEAN,
            'e2e/examples.config.ts': examplesConfig([
                '    // 放宽理由：老 GPU 的 MSAA 边缘抖动',
                '    expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.2 } },',
            ]),
            'e2e/webgpuExamples.config.ts': examplesConfig([
                '    // 放宽理由：OffscreenCanvas 由 Worker 驱动，页面级 freeze 补丁进不去',
                '    expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.1 } },',
            ]),
        });

        expect(result.status).toBe(0);
    }, 30000);

    it('★ 放宽项没有中文理由 → 退出码 1', () =>
    {
        const result = runGate('check-e2e-thresholds.mjs', {
            ...E2E_CLEAN,
            'e2e/examples.config.ts': examplesConfig([
                '    // older GPU MSAA edge jitter',
                '    expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.2 } },',
            ]),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('但没有中文理由注释');
    }, 30000);

    it('★ 主集放宽项超过 5 处 → 退出码 1', () =>
    {
        const overrides: string[] = [];

        for (let i = 1; i <= 6; i += 1)
        {
            overrides.push(`    // 放宽理由：第 ${i} 处老 GPU 抖动`);
            overrides.push('    expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.2 } },');
        }

        const result = runGate('check-e2e-thresholds.mjs', {
            ...E2E_CLEAN,
            'e2e/examples.config.ts': examplesConfig(overrides),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('放宽项 6 项，超过上限 5');
    }, 30000);

    it('★ webgpu 套件放宽项超过 1 处 → 退出码 1', () =>
    {
        const result = runGate('check-e2e-thresholds.mjs', {
            ...E2E_CLEAN,
            'e2e/webgpuExamples.config.ts': examplesConfig([
                '    // 放宽理由：worker 示例的页面级补丁进不去',
                '    expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.1 } },',
                '    // 放宽理由：粒子拖尾的随机抖动',
                '    expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.1 } },',
            ]),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('放宽项 2 项，超过上限 1');
    }, 30000);

    it('★ 全局默认被抬到 0.02 → 退出码 1', () =>
    {
        const result = runGate('check-e2e-thresholds.mjs', {
            ...E2E_CLEAN,
            'playwright.config.ts': 'export default { expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.02 } } };\n',
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('全局 maxDiffPixelRatio=0.02 超过 0.01');
    }, 30000);

    it('★ webgpu 独立套件的默认容差被放宽 → 退出码 1', () =>
    {
        const result = runGate('check-e2e-thresholds.mjs', {
            ...E2E_CLEAN,
            'e2e/playwright.webgpu-examples.config.ts':
                'export default { expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.02 } } };\n',
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('默认容差必须是 maxDiffPixels: 0');
    }, 30000);

    it('阈值正好 0.01（等于全局默认）不算放宽项 → 退出码 0（边界，不误报）', () =>
    {
        const result = runGate('check-e2e-thresholds.mjs', {
            ...E2E_CLEAN,
            'e2e/examples.config.ts': examplesConfig([
                '    expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01 } },',
            ]),
        });

        expect(result.status).toBe(0);
    }, 30000);

    it('★ 全局默认整条缺失 → 退出码 1（不能因为读不到就跳过）', () =>
    {
        const result = runGate('check-e2e-thresholds.mjs', {
            ...E2E_CLEAN,
            'playwright.config.ts': 'export default { expect: {} };\n',
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('找不到全局 maxDiffPixelRatio');
    }, 30000);

    it('★ 虚拟几何清单缺失 → 退出码 1（防止删配置后平凡通过）', () =>
    {
        const files = { ...E2E_CLEAN };

        delete files['e2e/virtualMesh.config.ts'];
        const result = runGate('check-e2e-thresholds.mjs', files);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('缺少 e2e/virtualMesh.config.ts');
    }, 30000);

    it('★ 虚拟几何清单放宽项无中文理由 → 退出码 1', () =>
    {
        const result = runGate('check-e2e-thresholds.mjs', {
            ...E2E_CLEAN,
            'e2e/virtualMesh.config.ts': virtualMeshConfig([
                "    { name: 'VirtualMeshDemo', maxDiffPixelRatio: 0.2 },",
            ]),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('e2e/virtualMesh.config.ts');
        expect(result.stderr).toContain('没有中文理由注释');
    }, 30000);
});

/** ci.yml 的默认行数（`ci.yml:NN` 引用的上界） */
const CI_YML_LINES = 40;

/** §2.1 步骤表的默认行数（脚本要求 ≥ 15） */
const CI_STEP_ROWS = 16;

/** R8 之外的文档门禁底稿的可调项 */
interface DocRefsOptions
{
    /** 文档里写多少处 `ci.yml:NN`（脚本要求 ≥ 10） */
    refs?: number;
    /** 把 ci.yml 的第 N 行挖成空行（1 起），并让文档引用它 */
    blankRef?: number;
    /** 额外引用一个越界行号 */
    outOfRangeRef?: number;
    /** 文档里声称的 `gates:host` 条数（实际是 3） */
    statedGatesHost?: number;
    /** 文档正文里「N 条宿主门禁」的写法（实际是 3；issue #604 起也判） */
    statedGatesHostPhrase?: number;
    /** AGENTS.md 里声称的 `prelint:ci` 条数（实际是 2） */
    statedPrelint?: number;
    /** §2.1 步骤表的行数（脚本要求 ≥ 15） */
    steps?: number;
    /** 额外加一行指向「CI 里不存在」的命令 */
    extraStep?: string;
}

/**
 * 铺一份文档行号引用门禁的合成仓库底稿。
 *
 * 三份文档 / workflow / `package.json` 必须**自洽**（10 处引用、16 步、条数断言一致），
 * 否则干净用例自己就红；每个用例只破坏一处，断言它对应的那条判据。
 *
 * @param options 破坏项（全部省略 = 干净底稿）
 * @returns 相对路径 → 内容
 */
function docRefsFixture(options: DocRefsOptions = {}): Record<string, string>
{
    const refs = options.refs ?? 10;
    const steps = options.steps ?? CI_STEP_ROWS;
    const blankRef = options.blankRef ?? 0;
    const outOfRange = options.outOfRangeRef ?? 0;
    const yml: string[] = [];

    for (let i = 1; i <= CI_YML_LINES; i += 1)
    {
        yml.push(blankRef === i ? '' : `      - run: node scripts/step-${i}.mjs`);
    }

    const rows = ['| 步骤 | 说明 | 命令 |', '|---|---|---|'];

    for (let i = 1; i <= steps; i += 1) rows.push(`| ${i} | 检查 ${i} | \`node scripts/step-${i}.mjs\` |`);
    if (options.extraStep) rows.push(`| ${steps + 1} | 额外 | \`${options.extraStep}\` |`);

    const refTokens: string[] = [];

    for (let i = 1; i <= refs; i += 1) refTokens.push(`\`ci.yml:${i}\``);
    if (outOfRange > 0) refTokens.push(`\`ci.yml:${outOfRange}\``);

    return {
        '.github/workflows/ci.yml': `${yml.join('\n')}\n`,
        'docs/CI.md': [
            '# CI',
            '',
            '### 2.1 步骤表',
            '',
            ...rows,
            '',
            '### 2.2 其它',
            '',
            `\`gates:host\` 共 **${options.statedGatesHost ?? 3} 条**命令。`,
            '',
            `同一份命令链在正文里又写了一遍：${options.statedGatesHostPhrase ?? 3} 条宿主门禁。`,
            '',
        ].join('\n'),
        'AGENTS.md': [
            '# AGENTS',
            '',
            `\`prelint:ci\` 钩子还会先跑 ${options.statedPrelint ?? 2} 条。`,
            '',
            `行号引用：${refTokens.join('、')}`,
            '',
        ].join('\n'),
        'package.json': `${JSON.stringify({
            name: 'fixture',
            scripts: {
                'gates:host': 'node a.mjs && node b.mjs && node c.mjs',
                'prelint:ci': 'node p.mjs && node q.mjs',
            },
        }, null, 4)}\n`,
    };
}

describe('check-doc-workflow-refs.mjs 的退出码（文档行号引用 / 条数断言）', () =>
{
    it('自洽底稿（10 处引用 + 16 步 + 条数一致）→ 退出码 0', () =>
    {
        const result = runGate('check-doc-workflow-refs.mjs', docRefsFixture());

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('都指向真实存在的行');
    }, 30000);

    it('★ 引用越界（ci.yml 没有那么多行）→ 退出码 1', () =>
    {
        const result = runGate('check-doc-workflow-refs.mjs', docRefsFixture({ outOfRangeRef: 9999 }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`而该文件只有 ${CI_YML_LINES + 1} 行`);
    }, 30000);

    it('★ 引用指到空行（行号漂一格）→ 退出码 1', () =>
    {
        const result = runGate('check-doc-workflow-refs.mjs', docRefsFixture({ blankRef: 6 }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('那一行是**空行**');
    }, 30000);

    it('★ 文档声称的 gates:host 条数与 package.json 不一致 → 退出码 1', () =>
    {
        const result = runGate('check-doc-workflow-refs.mjs', docRefsFixture({ statedGatesHost: 4 }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('说 gates:host 是 4 条，而 package.json 实际是 3 条');
    }, 30000);

    it('★ 文档正文里的「N 条宿主门禁」与 package.json 不一致 → 退出码 1', () =>
    {
        const result = runGate('check-doc-workflow-refs.mjs', docRefsFixture({ statedGatesHostPhrase: 4 }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('说 gates:host 是 4 条，而 package.json 实际是 3 条');
    }, 30000);

    it('★ AGENTS.md 声称的 prelint:ci 条数与 package.json 不一致 → 退出码 1', () =>
    {
        const result = runGate('check-doc-workflow-refs.mjs', docRefsFixture({ statedPrelint: 3 }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('说 prelint:ci 先跑 3 条，而 package.json 实际是 2 条');
    }, 30000);

    it('★ §2.1 步骤表写了 CI 里不存在的命令 → 退出码 1（门禁空转）', () =>
    {
        const result = runGate('check-doc-workflow-refs.mjs', docRefsFixture({ extraStep: 'node scripts/step-99.mjs' }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('在 ci.yml 与 prelint:ci 里都找不到');
    }, 30000);

    it('★ 行号引用只扫到 9 处（自证门槛 10）→ 退出码 1（扫描器空转不能平凡通过）', () =>
    {
        const result = runGate('check-doc-workflow-refs.mjs', docRefsFixture({ refs: 9 }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('只扫到 9 处行号引用');
    }, 30000);

    it('★ §2.1 只解析出 14 步（自证门槛 15）→ 退出码 1（表格格式变了要报出来）', () =>
    {
        const result = runGate('check-doc-workflow-refs.mjs', docRefsFixture({ steps: 14 }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('只解析出 14 步');
    }, 30000);
});

/**
 * 跑一次示例入口门禁：把入口页铺在临时目录的 `examples/` 下，用 `--dir` 指过去。
 *
 * `check-examples-imports.mjs` 的 `repoRoot` 取自脚本自身位置（真实仓库），
 * 所以 `@feng3d/*` 仍解析到真实包源码；只有被扫描的示例目录是合成的。
 *
 * @param files `examples/` 下的文件（相对 examples 根 → 内容）
 * @returns 退出码、stdout、stderr
 */
function runExamplesGate(files: Record<string, string>)
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-gate-examples-'));
    const examples = join(root, 'examples');
    const outFile = join(root, '__stdout.log');
    const errFile = join(root, '__stderr.log');

    try
    {
        mkdirSync(examples, { recursive: true });
        for (const [rel, content] of Object.entries(files)) writeFile(examples, rel, content);

        const out = openSync(outFile, 'w');
        const err = openSync(errFile, 'w');
        let result;

        try
        {
            result = spawnSync(process.execPath, [join(REPO, 'scripts', 'check-examples-imports.mjs'), '--dir', examples], {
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
        // Windows 上子进程刚退出时目录句柄可能还挂着（EBUSY），重试几次再放弃：
        // 否则「用例断言全对、却死在清理上」，是纯粹的假红。
        // issue #604 实测：**全量并行**跑时 5×100ms 不够（esbuild 子进程句柄释放被拖慢），
        // 单跑同一用例却一次就删掉——这是环境抖动，把窗口放宽到 50×200ms（最长 10 秒）。
        rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
    }
}

/** 一个干净的示例页：html 引用一个真实存在的脚本入口 */
const EXAMPLES_CLEAN: Record<string, string> = {
    'index.html': '<html><body><script type="module" src="./main.ts"></script></body></html>\n',
    'main.ts': 'export const value = 1;\n',
};

describe('check-examples-imports.mjs 的退出码 + 扫描量自证（示例入口可解析性）', () =>
{
    it('入口页与脚本入口都存在 → 退出码 0', () =>
    {
        const result = runExamplesGate(EXAMPLES_CLEAN);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('示例入口检查通过');
    }, 60000);

    it('★ html 引用的脚本不存在 → 退出码 1', () =>
    {
        const result = runExamplesGate({
            'index.html': '<html><body><script type="module" src="./nope.ts"></script></body></html>\n',
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('引用的脚本不存在');
    }, 60000);

    it('★ 示例 import 了引擎不存在的导出 → 退出码 1（等价于 Vite 的依赖扫描失败）', () =>
    {
        const result = runExamplesGate({
            'index.html': '<html><body><script type="module" src="./main.ts"></script></body></html>\n',
            'main.ts': "import { notARealExport } from '@feng3d/math';\n\nexport const value = notARealExport;\n",
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('notARealExport');
    }, 120000);

    it('★ 扫描根里一个入口页都没有 → 退出码 1 且报扫描量自证失败（原来是静默全绿）', () =>
    {
        const result = runExamplesGate({});

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('扫描量自证失败');
    }, 60000);

    it('★ 有入口页但一个脚本入口都没解析出来 → 退出码 1 且报扫描量自证失败', () =>
    {
        const result = runExamplesGate({
            'index.html': '<html><body>没有脚本入口的页面</body></html>\n',
        });

        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('扫描量自证失败');
    }, 60000);
});
