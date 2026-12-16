import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    collectExampleEntries,
    hasPreviewTrigger,
    parseArgs,
    parseTargetLabels,
    planPreview,
    resolveExampleSpec,
    toGithubOutputs,
} from '../preview-plan.mjs';

/**
 * `scripts/preview-plan.mjs` 的判据回归（issue #1069：PR 预览按需触发 + 最小范围构建）。
 *
 * 被守的口径：
 *   1. `preview` 触发标签（裸 preview / preview:<目标>）；
 *   2. 标签 / workflow_dispatch 输入能指定子站或单个示例页（含 `preview:vm` 别名）；
 *   3. 只有 `preview` 时按改动路径只建相关最小子站 / 示例页，不再默认engine+webgpu+editor；
 *   4. 未知目标 / 重名目标显式失败，不静默全量构建；
 *   5. 输出给 GitHub Actions 的 outputs 与 workflow 装配一致。
 */
const SCRIPT = join(process.cwd(), 'scripts', 'preview-plan.mjs');
const WORKFLOW = join(process.cwd(), '.github', 'workflows', 'pr-preview.yml');
const VM_ENTRY = 'src/webgpu/virtualMeshCapabilitySpike/index.html';
const WATER_ENTRY = 'src/material/WaterMaterialTest.html';
const entries = collectExampleEntries(process.cwd());

/** 临时目录辅助（测试结束必删）。 */
function withTemp(fn: (dir: string) => void)
{
    const dir = mkdtempSync(join(tmpdir(), 'feng3d-preview-plan-'));

    try
    {
        fn(dir);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe('preview-plan：触发标签', () =>
{
    it('preview 与 preview:* 都算预览触发标签，其它标签不算', () =>
    {
        expect(hasPreviewTrigger(['预览', '优化'])).toBe(false);
        expect(hasPreviewTrigger(['preview'])).toBe(true);
        expect(hasPreviewTrigger(['preview:webgpu'])).toBe(true);
        expect(hasPreviewTrigger(['bug', 'preview:vm'])).toBe(true);
    });

    it('parseTargetLabels 只提取 preview:<目标>，裸 preview 只负责触发', () =>
    {
        expect(parseTargetLabels(['preview', 'preview:vm', 'preview:webgpu', 'bug'])).toEqual(['vm', 'webgpu']);
        expect(parseTargetLabels(['preview'])).toEqual([]);
    });
});

describe('preview-plan：只带 preview 时按改动路径推断', () =>
{
    it('★ VM 原型示例改动 → 只构建 webgpu 的 VM 示例页（不建 engine / editor）', () =>
    {
        const plan = planPreview({
            labels: ['preview'],
            changedFiles: ['packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/index.ts'],
            entries,
        });

        expect(plan.mode).toBe('minimal');
        expect(plan.apps).toEqual([{ key: 'webgpu', full: false, entries: [VM_ENTRY] }]);
        expect(plan.targets).toEqual([{ app: 'webgpu', entry: VM_ENTRY, name: 'virtualMeshCapabilitySpike' }]);
    });

    it('引擎示例同名 ts 改动 → 只构建该引擎示例页', () =>
    {
        const plan = planPreview({
            labels: ['preview'],
            changedFiles: ['packages/feng3d/examples/src/material/WaterMaterialTest.ts'],
            entries,
        });

        expect(plan.apps).toEqual([{ key: 'engine', full: false, entries: [WATER_ENTRY] }]);
    });

    it('examples 共享配置改动 → 该子站整站（不牵连其它子站）', () =>
    {
        const plan = planPreview({
            labels: ['preview'],
            changedFiles: ['packages/webgpu/examples/vite.config.js'],
            entries,
        });

        expect(plan.apps).toEqual([{ key: 'webgpu', full: true, entries: [] }]);
        expect(plan.targets).toEqual([]);
    });

    it('editor 改动 → 只构建编辑器', () =>
    {
        const plan = planPreview({
            labels: ['preview'],
            changedFiles: ['packages/editor/src/preview/staticPreview.ts'],
            entries,
        });

        expect(plan.apps).toEqual([{ key: 'editor', full: true, entries: [] }]);
    });

    it('webgpu 源码改动 → 只构建 WebGPU 示例', () =>
    {
        const plan = planPreview({
            labels: ['preview'],
            changedFiles: ['packages/webgpu/src/index.ts'],
            entries,
        });

        expect(plan.apps).toEqual([{ key: 'webgpu', full: true, entries: [] }]);
    });

    it('tsl / reactivity / watcher 共享依赖改动 → 引擎与 WebGPU 两站整站，不建编辑器', () =>
    {
        const plan = planPreview({
            labels: ['preview'],
            changedFiles: ['packages/tsl/src/tokens.ts'],
            entries,
        });

        expect(plan.apps.map((app: { key: string }) => app.key)).toEqual(['engine', 'webgpu']);
        expect(plan.apps.every((app: { full: boolean }) => app.full)).toBe(true);
    });

    it('根 package.json / 本 workflow 改动 → 三站全量（影响所有构建）', () =>
    {
        for (const file of ['package.json', 'package-lock.json', '.github/workflows/pr-preview.yml'])
        {
            const plan = planPreview({ labels: ['preview'], changedFiles: [file], entries });

            expect(plan.apps.map((app: { key: string }) => app.key)).toEqual(['engine', 'webgpu', 'editor']);
            expect(plan.mode).toBe('full');
        }
    });

    it('只改 docs（未命中任何子站）→ 默认只构建引擎示例，不全量', () =>
    {
        const plan = planPreview({ labels: ['preview'], changedFiles: ['docs/CI.md'], entries });

        expect(plan.apps).toEqual([{ key: 'engine', full: true, entries: [] }]);
    });

    it('没有改动路径信息 → 默认只构建引擎示例（不是三站全量）', () =>
    {
        const plan = planPreview({ labels: ['preview'], changedFiles: [], entries });

        expect(plan.apps).toEqual([{ key: 'engine', full: true, entries: [] }]);
    });
});

describe('preview-plan：显式目标标签与 workflow_dispatch 输入', () =>
{
    it('preview:vm 别名 → 只构建 VM 示例页', () =>
    {
        const plan = planPreview({ labels: ['preview', 'preview:vm'], entries });

        expect(plan.apps).toEqual([{ key: 'webgpu', full: false, entries: [VM_ENTRY] }]);
        expect(plan.targets[0].name).toBe('virtualMeshCapabilitySpike');
    });

    it('preview:webgpu → 只构建 WebGPU 整站', () =>
    {
        const plan = planPreview({ labels: ['preview', 'preview:webgpu'], entries });

        expect(plan.apps).toEqual([{ key: 'webgpu', full: true, entries: [] }]);
    });

    it('preview:engine + preview:webgpu → 合并两个子站（不牵连编辑器）', () =>
    {
        const plan = planPreview({ labels: ['preview', 'preview:engine', 'preview:webgpu'], entries });

        expect(plan.apps.map((app: { key: string }) => app.key)).toEqual(['engine', 'webgpu']);
    });

    it('preview:all → 三站全量（旧行为）', () =>
    {
        const plan = planPreview({ labels: ['preview', 'preview:all'], entries });

        expect(plan.apps.map((app: { key: string }) => app.key)).toEqual(['engine', 'webgpu', 'editor']);
        expect(plan.mode).toBe('full');
    });

    it('preview:<示例名> → 只构建单个示例页（引擎与 WebGPU 都支持）', () =>
    {
        const enginePlan = planPreview({ labels: ['preview:WaterMaterialTest'], entries });
        const webgpuPlan = planPreview({ labels: ['preview:virtualMeshCapabilitySpike'], entries });

        expect(enginePlan.apps).toEqual([{ key: 'engine', full: false, entries: [WATER_ENTRY] }]);
        expect(webgpuPlan.apps).toEqual([{ key: 'webgpu', full: false, entries: [VM_ENTRY] }]);
    });

    it('preview:<app>/<入口路径> 可消除重名歧义', () =>
    {
        const plan = planPreview({ labels: [`preview:webgpu/${VM_ENTRY}`], entries });

        expect(plan.apps).toEqual([{ key: 'webgpu', full: false, entries: [VM_ENTRY] }]);
    });

    it('★ 未知示例目标 / 裸 index / 重名目标显式报错，不静默全量构建', () =>
    {
        expect(() => planPreview({ labels: ['preview:no-such-example-xyz'], entries })).toThrow(/未找到示例目标/);
        // 裸 index 有意不匹配（webgpu 示例全是 index.html，必须给目录名或路径）
        expect(() => planPreview({ labels: ['preview:index'], entries })).toThrow(/未找到示例目标/);
        // 重名示例必须报错要求更具体路径
        expect(() => planPreview({
            labels: ['preview:Foo'],
            entries: [
                { app: 'engine', entry: 'src/a/Foo.html' },
                { app: 'engine', entry: 'src/b/Foo.html' },
            ],
        })).toThrow(/不唯一/);
    });

    it('workflow_dispatch 指定 example → 只构建该示例；app=webgpu / editor / all 各自生效', () =>
    {
        const byExample = planPreview({
            event: 'workflow_dispatch',
            dispatchApp: 'auto',
            dispatchExample: 'virtualMeshCapabilitySpike',
            entries,
        });

        expect(byExample.apps).toEqual([{ key: 'webgpu', full: false, entries: [VM_ENTRY] }]);

        const byApp = planPreview({ event: 'workflow_dispatch', dispatchApp: 'webgpu', entries });

        expect(byApp.apps).toEqual([{ key: 'webgpu', full: true, entries: [] }]);

        const editorOnly = planPreview({ event: 'workflow_dispatch', dispatchApp: 'editor', entries });

        expect(editorOnly.apps).toEqual([{ key: 'editor', full: true, entries: [] }]);

        const all = planPreview({ event: 'workflow_dispatch', dispatchApp: 'all', entries });

        expect(all.apps.map((app: { key: string }) => app.key)).toEqual(['engine', 'webgpu', 'editor']);
    });

    it('workflow_dispatch 的 example 与限定 app 冲突 / app=all 同时给 example → 报错', () =>
    {
        expect(() => planPreview({
            event: 'workflow_dispatch',
            dispatchApp: 'webgpu',
            dispatchExample: 'WaterMaterialTest',
            entries,
        })).toThrow(/未找到示例目标/);

        expect(() => planPreview({
            event: 'workflow_dispatch',
            dispatchApp: 'all',
            dispatchExample: 'virtualMeshCapabilitySpike',
            entries,
        })).toThrow(/不能同时指定/);
    });

    it('resolveExampleSpec 限定子站时只在对应 examples 内查找', () =>
    {
        expect(resolveExampleSpec('WaterMaterialTest', entries, { app: 'engine' }).entry).toBe(WATER_ENTRY);
        expect(() => resolveExampleSpec('WaterMaterialTest', entries, { app: 'webgpu' })).toThrow(/未找到示例目标/);
    });
});

describe('preview-plan：GitHub outputs 与参数解析', () =>
{
    it('toGithubOutputs 输出 workflow 需要的全部字段（单行可写 GITHUB_OUTPUT）', () =>
    {
        const plan = planPreview({ labels: ['preview', 'preview:vm'], entries });
        const outputs = toGithubOutputs(plan);

        expect(outputs).toMatchObject({
            apps: 'webgpu',
            build_engine: 'false',
            build_webgpu: 'true',
            build_editor: 'false',
            engine_entries: '',
            webgpu_entries: VM_ENTRY,
            targets: `webgpu:${VM_ENTRY}`,
            mode: 'minimal',
        });
        expect(Object.values(outputs).every((value) => !/[\r\n]/.test(value))).toBe(true);
        expect(outputs.reason).toContain('preview:vm');
    });

    it('parseArgs 解析全部选项，非法 event 抛错', () =>
    {
        const options = parseArgs([
            '--event', 'workflow_dispatch',
            '--labels', 'preview,preview:vm',
            '--changed-files', 'changed.txt',
            '--dispatch-app', 'webgpu',
            '--dispatch-example', 'virtualMeshCapabilitySpike',
            '--root', '.',
            '--github-output', 'out.txt',
            '--summary-file', 'summary.md',
            '--json',
        ]);

        expect(options).toMatchObject({
            event: 'workflow_dispatch',
            labels: ['preview', 'preview:vm'],
            dispatchApp: 'webgpu',
            dispatchExample: 'virtualMeshCapabilitySpike',
            json: true,
        });
        expect(options.changedFiles).toBe(join(process.cwd(), 'changed.txt'));
        expect(() => parseArgs(['--event', 'push'])).toThrow(/pull_request 或 workflow_dispatch/);
        expect(() => parseArgs(['--unknown'])).toThrow(/未知参数/);
    });

    it('CLI：输出规划结果并追加 GITHUB_OUTPUT 与 step summary', () =>
    {
        withTemp((dir) =>
        {
            const changed = join(dir, 'changed.txt');
            const outFile = join(dir, 'github-output.txt');
            const summaryFile = join(dir, 'summary.md');
            const stdoutFile = join(dir, 'stdout.log');
            const stderrFile = join(dir, 'stderr.log');

            writeFileSync(
                changed,
                'packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/shaders.ts\n',
                'utf8',
            );
            writeFileSync(outFile, '', 'utf8');
            writeFileSync(summaryFile, '', 'utf8');

            const out = openSync(stdoutFile, 'w');
            const err = openSync(stderrFile, 'w');
            let result;

            try
            {
                // 输出重定向到文件而不是 pipe：受限沙箱禁止命名管道，pipe 会 spawn EPERM
                result = spawnSync(
                    process.execPath,
                    [
                        SCRIPT,
                        '--event', 'pull_request',
                        '--labels', 'preview',
                        '--changed-files', changed,
                        '--github-output', outFile,
                        '--summary-file', summaryFile,
                    ],
                    { stdio: ['ignore', out, err] },
                );
            }
            finally
            {
                closeSync(out);
                closeSync(err);
            }

            expect(result.status).toBe(0);

            const outputs = readFileSync(outFile, 'utf8');

            expect(outputs).toContain('apps=webgpu');
            expect(outputs).toContain('build_engine=false');
            expect(outputs).toContain('build_webgpu=true');
            expect(outputs).toContain('build_editor=false');
            expect(outputs).toContain(`webgpu_entries=${VM_ENTRY}`);
            expect(outputs).toContain(`targets=webgpu:${VM_ENTRY}`);
            expect(outputs).toContain('mode=minimal');
            expect(readFileSync(summaryFile, 'utf8')).toContain(VM_ENTRY);
            expect(readFileSync(stdoutFile, 'utf8')).toContain('minimal');
        });
    });

    it('CLI：未知目标标签退出码 1 并给出原因', () =>
    {
        withTemp((dir) =>
        {
            const outFile = join(dir, 'out.log');

            const out = openSync(outFile, 'w');
            let result;

            try
            {
                result = spawnSync(
                    process.execPath,
                    [SCRIPT, '--labels', 'preview:no-such-example-xyz', '--changed-files', join(dir, 'none.txt')],
                    { stdio: ['ignore', out, out] },
                );
            }
            finally
            {
                closeSync(out);
            }

            // --changed-files 先校验文件存在；补一个空文件后应命中“未找到示例目标”
            expect(result.status).toBe(1);

            writeFileSync(join(dir, 'changed.txt'), '', 'utf8');

            const out2 = openSync(outFile, 'w');
            let result2;

            try
            {
                result2 = spawnSync(
                    process.execPath,
                    [SCRIPT, '--labels', 'preview:no-such-example-xyz', '--changed-files', join(dir, 'changed.txt')],
                    { stdio: ['ignore', out2, out2] },
                );
            }
            finally
            {
                closeSync(out2);
            }

            expect(result2.status).toBe(1);
            expect(readFileSync(outFile, 'utf8')).toContain('未找到示例目标');
        });
    });
});

describe('preview-plan：workflow 装配（issue #1069）', () =>
{
    it('pull_request 类型包含 labeled/unlabeled，gate 调用 preview-gate.mjs 且不读取 secret', () =>
    {
        const workflow = readFileSync(WORKFLOW, 'utf8');
        const gateStart = workflow.indexOf('  gate:');
        const previewStart = workflow.indexOf('  preview:');
        const gate = workflow.slice(gateStart, previewStart);

        expect(workflow).toContain('types: [opened, synchronize, reopened, ready_for_review, labeled, unlabeled]');
        expect(gateStart).toBeGreaterThan(-1);
        expect(previewStart).toBeGreaterThan(gateStart);
        expect(gate).toContain('node scripts/preview-gate.mjs');
        expect(gate).toContain('--github-output "$GITHUB_OUTPUT"');
        expect(gate).toContain('--summary-file "$GITHUB_STEP_SUMMARY"');
        expect(gate).toContain('contents: read');
        expect(gate).not.toContain('secrets.');
        expect(workflow).toContain('needs: gate');
        expect(workflow).toContain("needs.gate.outputs.run == 'true'");
    });

    it('按目标规划并只构建需要的子站 / 示例（FENG3D_PREVIEW_ENTRIES + --target）', () =>
    {
        const workflow = readFileSync(WORKFLOW, 'utf8');

        expect(workflow).toContain('scripts/preview-plan.mjs');
        expect(workflow).toContain('--github-output');
        expect(workflow).toContain('FENG3D_PREVIEW_ENTRIES');
        expect(workflow).toContain("steps.plan.outputs.build_engine == 'true'");
        expect(workflow).toContain("steps.plan.outputs.build_webgpu == 'true'");
        expect(workflow).toContain("steps.plan.outputs.build_editor == 'true'");
        expect(workflow).toContain('--target "$token"');
        expect(workflow).toContain('preview:vm');
        expect(workflow).toContain('inputs.example');
        expect(workflow).toContain('inputs.app');
    });

    it('concurrency 放在 preview job 级（gate 跳过不会打断正在构建的预览）', () =>
    {
        const workflow = readFileSync(WORKFLOW, 'utf8');

        expect(workflow).not.toMatch(/^concurrency:/m);
        expect(workflow).toMatch(/^ {4}concurrency:/m);
        expect(workflow).toContain('cancel-in-progress: true');
    });

    it('两个 examples 的 vite 配置与 workflow 共用 FENG3D_PREVIEW_ENTRIES 过滤契约', () =>
    {
        for (const file of ['packages/feng3d/examples/vite.config.ts', 'packages/webgpu/examples/vite.config.js'])
        {
            const config = readFileSync(join(process.cwd(), file), 'utf8');

            expect(config).toContain("PREVIEW_ENTRIES_ENV = 'FENG3D_PREVIEW_ENTRIES'");
            // 过滤时始终保留根 index.html：预览站以 <app>/index.html 识别子站
            expect(config).toContain("entries.includes('index.html')");
            // 非法入口必须显式失败，避免静默全量 / 空构建
            expect(config).toContain('指定的入口不存在');
        }
    });
});
