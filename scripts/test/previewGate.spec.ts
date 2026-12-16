import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    decidePreviewGate,
    formatSkipSummary,
    parseArgs,
    parseBoolean,
    toGithubOutputs,
} from '../preview-gate.mjs';

/**
 * `scripts/preview-gate.mjs` 的判据回归（issue #1069 / PR #1070 审核修复项）。
 *
 * 被守的口径（workflow 的 `gate` job 直接调用本脚本，测试与线上执行同一份逻辑）：
 *   1. 同仓库非 Draft 无 preview 标签 → 跳过（并输出原因 / `::notice` / step summary）；
 *   2. Draft（无论有无标签）→ 跳过，原因明确为 Draft；
 *   3. 带 `preview` 或 `preview:<目标>` 标签 → 放行；
 *   4. fork（无论 Draft / 标签）→ 跳过，优先级 fork > Draft > 标签；
 *   5. `workflow_dispatch` → 门禁直接放行（fork / draft 仍由 preview job 的解析步骤校验）；
 *   6. 缺少 PR 号 / 非法事件 / 缺少 repo 等显式失败（退出码 1）；
 *   7. CLI 的 `GITHUB_OUTPUT`、`::notice`、job summary 文件写入行为。
 */
const SCRIPT = join(process.cwd(), 'scripts', 'preview-gate.mjs');
const WORKFLOW = join(process.cwd(), '.github', 'workflows', 'pr-preview.yml');
const DOCS = join(process.cwd(), 'docs', 'CI.md');
const REPO = 'feng3d-labs/feng3d';
const FORK = 'someone/feng3d';

/** 同仓库非 Draft PR 的基准输入。 */
function baseInput(overrides: Record<string, unknown> = {})
{
    return {
        event: 'pull_request',
        labels: [],
        draft: false,
        headRepo: REPO,
        repo: REPO,
        prNumber: 1070,
        ...overrides,
    };
}

/** 临时目录辅助（测试结束必删）。 */
function withTemp(fn: (dir: string) => void)
{
    const dir = mkdtempSync(join(tmpdir(), 'feng3d-preview-gate-'));

    try
    {
        fn(dir);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

/** 跑一次 gate CLI，返回退出码 + stdout / stderr / outputs / summary 文本。 */
function runCli(args: string[], dir: string)
{
    const stdoutFile = join(dir, 'stdout.log');
    const stderrFile = join(dir, 'stderr.log');
    const out = openSync(stdoutFile, 'w');
    const err = openSync(stderrFile, 'w');
    let result;

    try
    {
        // 输出重定向到文件而不是 pipe：受限沙箱禁止命名管道，pipe 会 spawn EPERM
        result = spawnSync(process.execPath, [SCRIPT, ...args], { stdio: ['ignore', out, err] });
    }
    finally
    {
        closeSync(out);
        closeSync(err);
    }

    return {
        status: result.status,
        stdout: readFileSync(stdoutFile, 'utf8'),
        stderr: readFileSync(stderrFile, 'utf8'),
    };
}

describe('preview-gate：pull_request 判定', () =>
{
    it('★ 同仓库非 Draft、无 preview 标签 → 跳过并说明按需触发', () =>
    {
        const decision = decidePreviewGate(baseInput({ labels: ['bug', '优化'] }));

        expect(decision).toMatchObject({ run: false, skipped: true, pr: '1070', event: 'pull_request' });
        expect(decision.reason).toMatch(/未带 preview 或 preview:<目标> 标签/);
    });

    it('Draft（即使带 preview 标签）→ 跳过，原因为 Draft', () =>
    {
        const noLabel = decidePreviewGate(baseInput({ draft: true }));
        const withLabel = decidePreviewGate(baseInput({ draft: true, labels: ['preview', 'preview:vm'] }));

        expect(noLabel.run).toBe(false);
        expect(noLabel.reason).toMatch(/仍是 Draft/);
        expect(withLabel.run).toBe(false);
        expect(withLabel.reason).toMatch(/仍是 Draft/);
    });

    it('非 Draft + preview 标签 → 放行', () =>
    {
        const plan = decidePreviewGate(baseInput({ labels: ['preview'] }));
        const both = decidePreviewGate(baseInput({ labels: ['preview', 'preview:vm'] }));

        expect(plan).toMatchObject({ run: true, skipped: false });
        expect(plan.reason).toContain('PR 带 preview 标签');
        expect(plan.reason).toContain('（preview）');
        expect(both.run).toBe(true);
        expect(both.reason).toContain('preview,preview:vm');
    });

    it('非 Draft + 仅 preview:<目标> 标签（未加裸 preview）也放行', () =>
    {
        for (const label of ['preview:vm', 'preview:webgpu', 'preview:engine', 'preview:editor', 'preview:all', 'preview:WaterMaterialTest'])
        {
            const decision = decidePreviewGate(baseInput({ labels: [label] }));

            expect(decision.run).toBe(true);
            expect(decision.reason).toContain(label);
        }
    });

    it('近似但不是 preview 的标签不触发（previewx / my-preview / Preview）', () =>
    {
        for (const label of ['previewx', 'my-preview', 'Preview', 'preview-'])
        {
            expect(decidePreviewGate(baseInput({ labels: [label] })).run).toBe(false);
        }
    });

    it('★ fork PR → 跳过，且优先级高于 Draft 与 preview 标签', () =>
    {
        const forkOnly = decidePreviewGate(baseInput({ headRepo: FORK }));
        const forkWithLabel = decidePreviewGate(baseInput({ headRepo: FORK, labels: ['preview'] }));
        const forkDraft = decidePreviewGate(baseInput({ headRepo: FORK, draft: true, labels: ['preview:vm'] }));
        const deletedHead = decidePreviewGate(baseInput({ headRepo: '' }));

        for (const decision of [forkOnly, forkWithLabel, forkDraft, deletedHead])
        {
            expect(decision.run).toBe(false);
            expect(decision.reason).toMatch(/来自 fork 的 PR/);
        }

        expect(forkDraft.reason).toMatch(/来自 fork 的 PR/);
        expect(forkDraft.reason).not.toMatch(/Draft/);
        expect(deletedHead.reason).toContain('已删除');
    });

    it('同仓库非 Draft + preview 标签不被误判为 fork', () =>
    {
        expect(decidePreviewGate(baseInput({ headRepo: REPO, labels: ['preview:vm'] })).run).toBe(true);
    });

    it('标签字符串形式（逗号分隔）与数组等价', () =>
    {
        expect(decidePreviewGate(baseInput({ labels: 'preview,preview:vm' })).run).toBe(true);
        expect(decidePreviewGate(baseInput({ labels: 'preview,preview:vm', draft: 'true' })).run).toBe(false);
        expect(decidePreviewGate(baseInput({ labels: ' bug , 优化 ' })).run).toBe(false);
    });

    it('缺少 PR 号 / 缺少 repo / 非法事件 → 抛错', () =>
    {
        expect(() => decidePreviewGate(baseInput({ prNumber: '' }))).toThrow(/pull_request 事件缺少 PR 号/);
        expect(() => decidePreviewGate(baseInput({ repo: '' }))).toThrow(/--repo/);
        expect(() => decidePreviewGate(baseInput({ event: 'push' }))).toThrow(/未知事件类型/);
        expect(() => decidePreviewGate(baseInput({ draft: 'maybe' }))).toThrow(/true 或 false/);
    });
});

describe('preview-gate：workflow_dispatch 与判定优先级', () =>
{
    it('★ workflow_dispatch 直接放行（无论标签 / Draft / fork）', () =>
    {
        const manual = decidePreviewGate({
            event: 'workflow_dispatch',
            prNumber: 1070,
            labels: [],
            draft: true,
            headRepo: FORK,
            repo: REPO,
        });

        expect(manual).toMatchObject({ run: true, skipped: false, event: 'workflow_dispatch', pr: '1070' });
        expect(manual.reason).toContain('workflow_dispatch 手动触发');
    });

    it('workflow_dispatch 缺少 pr 输入 → 抛错', () =>
    {
        expect(() => decidePreviewGate({ event: 'workflow_dispatch', prNumber: '' }))
            .toThrow(/workflow_dispatch 缺少 pr 输入/);
    });

    it('★ 优先级矩阵：fork > Draft > 无 preview 标签；有标签放行；dispatch 直接放行', () =>
    {
        const cases: { name: string, input: Record<string, unknown>, run: boolean, reason: RegExp }[] = [
            { name: 'fork + draft + label → fork', input: baseInput({ headRepo: FORK, draft: true, labels: ['preview'] }), run: false, reason: /来自 fork 的 PR/ },
            { name: '同仓 + draft + label → draft', input: baseInput({ draft: true, labels: ['preview'] }), run: false, reason: /仍是 Draft/ },
            { name: '同仓 + 非 draft + 无标签 → 无标签', input: baseInput({ labels: ['bug'] }), run: false, reason: /未带 preview/ },
            { name: '同仓 + 非 draft + preview:* → 放行', input: baseInput({ labels: ['preview:vm'] }), run: true, reason: /preview:vm/ },
            { name: 'dispatch + 无标签/draft/fork → 放行', input: baseInput({ event: 'workflow_dispatch', draft: true, headRepo: FORK, labels: [] }), run: true, reason: /workflow_dispatch/ },
        ];

        for (const item of cases)
        {
            const decision = decidePreviewGate(item.input as Parameters<typeof decidePreviewGate>[0]);

            expect(decision.run, item.name).toBe(item.run);
            expect(decision.reason, item.name).toMatch(item.reason);
        }
    });
});

describe('preview-gate：GITHUB_OUTPUT / summary / 参数解析', () =>
{
    it('toGithubOutputs 只有单行 run / reason 两个键', () =>
    {
        const skip = toGithubOutputs(decidePreviewGate(baseInput({ labels: [] })));
        const run = toGithubOutputs(decidePreviewGate(baseInput({ labels: ['preview:vm'] })));

        expect(Object.keys(skip)).toEqual(['run', 'reason']);
        expect(skip.run).toBe('false');
        expect(skip.reason).toContain('未带 preview');
        expect(run.run).toBe('true');
        expect(run.reason).toContain('preview:vm');
        expect(Object.values(skip).every((value) => !/[\r\n]/.test(value))).toBe(true);
        expect(Object.values(run).every((value) => !/[\r\n]/.test(value))).toBe(true);
    });

    it('formatSkipSummary 含原因、开启方式、unlabeled 说明与“不是失败”', () =>
    {
        const decision = decidePreviewGate(baseInput({ labels: [] }));
        const summary = formatSkipSummary(decision);

        expect(summary).toContain('PR 预览已跳过（按需触发）');
        expect(summary).toContain('PR：#1070');
        expect(summary).toContain(decision.reason);
        expect(summary).toContain('preview:vm');
        expect(summary).toContain('workflow_dispatch');
        expect(summary).toContain('不会自动删除已发布的预览目录');
        expect(summary).toContain('本次跳过**不是失败**');
    });

    it('parseBoolean 只接受 true / false（含布尔与大小写）', () =>
    {
        expect(parseBoolean(true)).toBe(true);
        expect(parseBoolean(false)).toBe(false);
        expect(parseBoolean('TRUE')).toBe(true);
        expect(parseBoolean(' true ')).toBe(true);
        expect(parseBoolean('false')).toBe(false);
        expect(parseBoolean('')).toBe(false);
        expect(() => parseBoolean('yes')).toThrow(/true 或 false/);
    });

    it('parseArgs 解析全部选项；非法 event / draft / 未知参数抛错', () =>
    {
        const options = parseArgs([
            '--event', 'pull_request',
            '--labels', 'preview,preview:vm',
            '--draft', 'false',
            '--head-repo', REPO,
            '--repo', REPO,
            '--pr', '1070',
            '--github-output', 'out.txt',
            '--summary-file', 'summary.md',
            '--json',
        ]);

        expect(options).toMatchObject({
            event: 'pull_request',
            labels: ['preview', 'preview:vm'],
            draft: false,
            headRepo: REPO,
            repo: REPO,
            prNumber: '1070',
            githubOutput: 'out.txt',
            summaryFile: 'summary.md',
            json: true,
        });
        expect(parseArgs(['--labels', '', '--pr', '42']).labels).toEqual([]);
        expect(() => parseArgs(['--event', 'push'])).toThrow(/--event 只能是/);
        expect(() => parseArgs(['--draft', 'yes'])).toThrow(/true 或 false/);
        expect(() => parseArgs(['--unknown'])).toThrow(/未知参数/);
        expect(() => parseArgs(['--pr'])).toThrow(/需要一个值/);
    });
});

describe('preview-gate：CLI 输出行为', () =>
{
    it('★ 跳过（非 Draft 无标签）：退出码 0，写 GITHUB_OUTPUT、::notice 与 step summary', () =>
    {
        withTemp((dir) =>
        {
            const outputFile = join(dir, 'github-output.txt');
            const summaryFile = join(dir, 'summary.md');
            const out = runCli([
                '--event', 'pull_request',
                '--pr', '1070',
                '--labels', '',
                '--draft', 'false',
                '--head-repo', REPO,
                '--repo', REPO,
                '--github-output', outputFile,
                '--summary-file', summaryFile,
            ], dir);

            expect(out.status).toBe(0);
            expect(out.stdout).toContain('PR 预览门禁：run=false（');
            expect(out.stdout).toContain('::notice title=跳过 PR 预览::');
            expect(out.stdout).toContain('未带 preview 或 preview:<目标> 标签');

            const outputs = readFileSync(outputFile, 'utf8');

            expect(outputs).toContain('run=false');
            expect(outputs).toContain('reason=PR 未带 preview');

            const summary = readFileSync(summaryFile, 'utf8');

            expect(summary).toContain('PR 预览已跳过（按需触发）');
            expect(summary).toContain('PR：#1070');
            expect(summary).toContain('preview:vm');
        });
    });

    it('★ 放行（非 Draft + preview:vm）：退出码 0，不写 ::notice / summary，reason 含命中标签', () =>
    {
        withTemp((dir) =>
        {
            const outputFile = join(dir, 'github-output.txt');
            const summaryFile = join(dir, 'summary.md');

            writeFileSync(summaryFile, '', 'utf8');

            const out = runCli([
                '--event', 'pull_request',
                '--pr', '1070',
                '--labels', 'preview,preview:vm',
                '--draft', 'false',
                '--head-repo', REPO,
                '--repo', REPO,
                '--github-output', outputFile,
                '--summary-file', summaryFile,
            ], dir);

            expect(out.status).toBe(0);
            expect(out.stdout).toContain('PR 预览门禁：run=true（');
            expect(out.stdout).toContain('preview:vm');
            expect(out.stdout).not.toContain('::notice');

            const outputs = readFileSync(outputFile, 'utf8');

            expect(outputs).toContain('run=true');
            expect(outputs).toContain('reason=PR 带 preview 标签（preview,preview:vm）');
            expect(readFileSync(summaryFile, 'utf8')).toBe('');
        });
    });

    it('Draft 跳过原因在 CLI 输出中明确为 Draft（不误报未带标签）', () =>
    {
        withTemp((dir) =>
        {
            const outputFile = join(dir, 'github-output.txt');
            const out = runCli([
                '--event', 'pull_request',
                '--pr', '1070',
                '--labels', 'preview,preview:vm',
                '--draft', 'true',
                '--head-repo', REPO,
                '--repo', REPO,
                '--github-output', outputFile,
            ], dir);

            expect(out.status).toBe(0);
            expect(out.stdout).toContain('::notice title=跳过 PR 预览::PR 仍是 Draft');
            expect(readFileSync(outputFile, 'utf8')).toContain('reason=PR 仍是 Draft');
            expect(readFileSync(outputFile, 'utf8')).not.toContain('未带 preview');
        });
    });

    it('缺少 PR 号 → 退出码 1 并输出错误', () =>
    {
        withTemp((dir) =>
        {
            const out = runCli([
                '--event', 'pull_request',
                '--labels', 'preview',
                '--draft', 'false',
                '--head-repo', REPO,
                '--repo', REPO,
            ], dir);

            expect(out.status).toBe(1);
            expect(out.stderr).toContain('缺少 PR 号');
        });
    });

    it('--json 输出合法 JSON 判定结果', () =>
    {
        withTemp((dir) =>
        {
            const out = runCli([
                '--event', 'pull_request',
                '--pr', '1070',
                '--labels', 'preview:vm',
                '--draft', 'false',
                '--head-repo', REPO,
                '--repo', REPO,
                '--json',
            ], dir);

            expect(out.status).toBe(0);

            const decision = JSON.parse(out.stdout);

            expect(decision).toMatchObject({ run: true, skipped: false, pr: '1070', event: 'pull_request' });
        });
    });

    it('脚本文件存在（防路径写错导致 gate job 静默失败）', () =>
    {
        expect(existsSync(SCRIPT)).toBe(true);
    });
});

describe('preview-gate：workflow / 文档装配', () =>
{
    it('pull_request 类型含 labeled / unlabeled；gate job 检出并调用 preview-gate.mjs（只读权限、不读 secret）', () =>
    {
        const workflow = readFileSync(WORKFLOW, 'utf8');
        const gateStart = workflow.indexOf('  gate:');
        const previewStart = workflow.indexOf('  preview:');
        const gate = workflow.slice(gateStart, previewStart);

        expect(workflow).toContain('types: [opened, synchronize, reopened, ready_for_review, labeled, unlabeled]');
        expect(gateStart).toBeGreaterThan(-1);
        expect(previewStart).toBeGreaterThan(gateStart);
        expect(gate).toContain('uses: actions/checkout@v4');
        expect(gate).toContain('node scripts/preview-gate.mjs');
        expect(gate).toContain('--github-output "$GITHUB_OUTPUT"');
        expect(gate).toContain('--summary-file "$GITHUB_STEP_SUMMARY"');
        expect(gate).toMatch(/permissions:\s*\n\s*contents: read/);
        expect(gate).not.toContain('secrets.');
        // 旧版内联 bash 判据已抽到脚本，workflow 里不应再有重复实现
        expect(gate).not.toContain('has_preview=true');
        expect(gate).not.toContain('reason="PR 未带 preview');
        expect(workflow).toContain('needs: gate');
        expect(workflow).toContain("needs.gate.outputs.run == 'true'");
    });

    it('文档说明 gate 脚本、unlabeled 行为与 scripts/preview-*.mjs 路径口径', () =>
    {
        const docs = readFileSync(DOCS, 'utf8');

        expect(docs).toContain('scripts/preview-gate.mjs');
        expect(docs).toContain('scripts/test/previewGate.spec.ts');
        expect(docs).toContain('scripts/preview-*.mjs');
        expect(docs).toContain('unlabeled');
        expect(docs).toContain('不会自动删除已发布的预览目录');
        // 旧措辞「例如只改 scripts/」已不准确（paths 明确含 scripts/preview-*.mjs）
        expect(docs).not.toContain('例如只改 `scripts/`');
    });
});
