#!/usr/bin/env node
/**
 * PR 预览的「按需触发」门禁判定（`.github/workflows/pr-preview.yml` 的 `gate` job 判据实现）。
 *
 * ## 它决定什么
 *
 * issue #1069 起，PR 预览默认不再自动构建：只有满足条件时才放行 `preview` job。
 * 本脚本把原先写在 workflow 里的内联 bash 判据抽出来，便于单测覆盖所有分支
 * （`scripts/test/previewGate.spec.ts`），workflow 的 `gate` job 只负责检出代码并调用本脚本：
 *
 *   - **`workflow_dispatch`**：手动触发一律放行（`run=true`）；fork / draft / 同仓库校验由
 *     后续 `preview` job 的「解析目标 PR」步骤继续把关（与旧行为一致）。
 *   - **`pull_request`**：优先级从高到低为
 *       1. 缺少 PR 号 → 报错（退出码 1）；
 *       2. **fork**（`headRepo !== repo`）→ 跳过（fork 拿不到 `PREVIEWS_SSH_KEY`，
 *          也不能把 deploy key 暴露给 fork 代码）；
 *       3. **Draft** → 跳过（转为 Ready for review 时 `ready_for_review` 事件会重新评估）；
 *       4. **未带 `preview` / `preview:<目标>` 标签** → 跳过（按需触发，普通 bugfix PR 不再构建）；
 *       5. 其余（同仓库 + 非 Draft + 带预览标签）→ 放行（`run=true`）。
 *
 *   标签规则与 `scripts/preview-plan.mjs` 共用 `hasPreviewTrigger`（同一份判据，避免两处分叉）。
 *
 * ## 跳过时的输出
 *
 *   - `GITHUB_OUTPUT` 追加 `run=false` / `reason=<单行原因>`；
 *   - 标准输出打印 `PR 预览门禁：run=false（原因）` 与 `::notice title=跳过 PR 预览::原因`；
 *   - 若传 `--summary-file`（通常为 `$GITHUB_STEP_SUMMARY`），追加跳过说明（原因 + 如何开启预览）。
 *   跳过是**正常成功退出（退出码 0）**，不是失败。
 *
 * ## 用法
 *
 * ```bash
 * node scripts/preview-gate.mjs --event pull_request --labels "preview,preview:vm" \
 *     --draft false --head-repo feng3d-labs/feng3d --repo feng3d-labs/feng3d --pr 42 \
 *     --github-output "$GITHUB_OUTPUT" --summary-file "$GITHUB_STEP_SUMMARY"
 * ```
 *
 * 退出码：`0` 正常（含跳过）；`1` 参数错误 / 缺少 PR 号 / 缺少 repo 等。
 */
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { hasPreviewTrigger } from './preview-plan.mjs';

/** 门禁支持的事件类型。 */
export const PREVIEW_EVENTS = ['pull_request', 'workflow_dispatch'];

/**
 * 解析布尔选项（`true` / `false`，大小写不敏感；空串按 `false`）。
 *
 * @param {unknown} value 原始值（boolean 或字符串）
 * @param {string} [name] 选项名（错误提示用）
 * @returns {boolean} 解析结果
 * @throws {Error} 非 true / false 时抛出
 */
export function parseBoolean(value, name = 'draft')
{
    if (typeof value === 'boolean')
    {
        return value;
    }

    const text = String(value ?? '').trim().toLowerCase();

    if (text === 'true')
    {
        return true;
    }

    if (text === 'false' || text === '')
    {
        return false;
    }

    throw new Error(`--${name} 只能是 true 或 false，收到：${String(value)}`);
}

/**
 * 把标签（数组或逗号分隔字符串）归一化为去空白列表。
 *
 * @param {readonly unknown[] | string} labels 标签
 * @returns {string[]} 归一化后的标签列表
 */
function normalizeLabels(labels)
{
    const list = Array.isArray(labels) ? labels : String(labels ?? '').split(',');

    return list.map((label) => String(label ?? '').trim()).filter(Boolean);
}

/**
 * 判定本次运行是否需要构建 PR 预览。
 *
 * @param {object} [options] 选项
 * @param {'pull_request' | 'workflow_dispatch'} [options.event] 事件类型
 * @param {readonly unknown[] | string} [options.labels] PR 标签（数组或逗号分隔字符串）
 * @param {boolean | string} [options.draft] PR 是否为 Draft
 * @param {string} [options.headRepo] PR head 仓库 `owner/name`（pull_request 用）
 * @param {string} [options.repo] 当前仓库 `owner/name`（`GITHUB_REPOSITORY`）
 * @param {string | number} [options.prNumber] PR 号
 * @returns {{ event: string, pr: string, run: boolean, skipped: boolean, reason: string }} 判定结果
 * @throws {Error} 事件非法 / 缺少 PR 号 / pull_request 缺少 repo / draft 非法时抛出
 */
export function decidePreviewGate({
    event = 'pull_request',
    labels = [],
    draft = false,
    headRepo = '',
    repo = '',
    prNumber = '',
} = {})
{
    const eventName = String(event ?? '').trim();

    if (!PREVIEW_EVENTS.includes(eventName))
    {
        throw new Error(`未知事件类型：${String(event)}（只支持 ${PREVIEW_EVENTS.join(' / ')}）`);
    }

    const pr = String(prNumber ?? '').trim();

    if (!pr)
    {
        throw new Error(eventName === 'workflow_dispatch' ? 'workflow_dispatch 缺少 pr 输入' : 'pull_request 事件缺少 PR 号');
    }

    const labelList = normalizeLabels(labels);
    const skip = (reason) => ({ event: eventName, pr, run: false, skipped: true, reason });

    // 手动触发一律放行：fork / draft 校验仍由 preview job 的「解析目标 PR」步骤负责（旧行为不变）
    if (eventName === 'workflow_dispatch')
    {
        return {
            event: eventName,
            pr,
            run: true,
            skipped: false,
            reason: `workflow_dispatch 手动触发（PR #${pr}）`,
        };
    }

    const repository = String(repo ?? '').trim();

    if (!repository)
    {
        throw new Error('pull_request 门禁需要 --repo（GITHUB_REPOSITORY）用于同仓库校验');
    }

    const head = String(headRepo ?? '').trim();
    const isDraft = parseBoolean(draft, 'draft');

    // 优先级：fork > draft > preview 标签（与旧 workflow 内联 bash 的判定顺序一致）
    if (head !== repository)
    {
        return skip(
            `来自 fork 的 PR（${head || '已删除'}）不构建预览：fork 拿不到 PREVIEWS_SSH_KEY，`
            + '且不能把 deploy key 暴露给 fork 代码',
        );
    }

    if (isDraft)
    {
        return skip('PR 仍是 Draft：转为 Ready for review 且带 preview 标签时才触发（ready_for_review 事件会重新评估）');
    }

    if (!hasPreviewTrigger(labelList))
    {
        return skip('PR 未带 preview 或 preview:<目标> 标签 —— 按需触发，跳过预览构建');
    }

    return {
        event: eventName,
        pr,
        run: true,
        skipped: false,
        reason: `PR 带 preview 标签（${labelList.join(',')}），按需构建预览`,
    };
}

/**
 * 转成 GitHub Actions step outputs（值均为单行字符串）。
 *
 * @param {{ run: boolean, reason: string }} decision 判定结果
 * @returns {{ run: string, reason: string }} outputs
 */
export function toGithubOutputs(decision)
{
    return {
        run: decision.run ? 'true' : 'false',
        reason: String(decision.reason ?? '').replace(/[\r\n]+/g, ' ').trim(),
    };
}

/**
 * 跳过时写进 job summary 的 Markdown 说明。
 *
 * @param {{ pr: string, reason: string }} decision 判定结果
 * @returns {string} Markdown 文本
 */
export function formatSkipSummary(decision)
{
    return [
        '### ⏭️ PR 预览已跳过（按需触发）',
        '',
        `- PR：#${decision.pr || '未知'}`,
        `- 原因：${decision.reason}`,
        '',
        '本工作流按需触发：**只有带 `preview`（或 `preview:<目标>`）标签的 PR 才会构建并发布预览**，普通 bugfix PR 不再整套构建示例站。',
        '',
        '需要预览时：给 PR 添加 `preview` 标签（最小范围按改动路径推断），或添加目标标签：',
        '`preview:engine` / `preview:webgpu` / `preview:editor` / `preview:all` / `preview:vm` / `preview:<示例名>`。',
        '也可以手动运行本工作流（workflow_dispatch）并填写 `pr`（可选 `app` / `example` 指定目标）。',
        '',
        '移除 `preview` 标签会重新评估 gate（不再构建新预览），但**不会自动删除已发布的预览目录**；清理请用 PR preview cleanup workflow。',
        '',
        '本次跳过**不是失败**；常规的 lint / 类型检查 / 单元测试仍由 `ci.yml` 负责。',
    ].join('\n');
}

/** 打印帮助。 */
function printHelp()
{
    console.log(`用法：node scripts/preview-gate.mjs --event <pull_request|workflow_dispatch> --pr <号> [--labels <逗号分隔>] [--draft true|false] [--head-repo <owner/name>] [--repo <owner/name>] [--github-output <文件>] [--summary-file <文件>] [--json] [--help]

PR 预览按需触发的门禁判定：决定是否放行 preview job，并在跳过时输出原因 / notice / job summary。

  --event <类型>          pull_request（默认）或 workflow_dispatch
  --pr <号>               PR 号（必填；workflow_dispatch 对应 inputs.pr）
  --labels <标签列表>     PR 标签（逗号分隔）
  --draft <true|false>    PR 是否 Draft（默认 false）
  --head-repo <owner/name> PR head 仓库（pull_request 用；与 --repo 不同即视为 fork）
  --repo <owner/name>     当前仓库 GITHUB_REPOSITORY
  --github-output <文件>  追加 GitHub Actions outputs（run / reason）
  --summary-file <文件>   跳过时追加 Markdown 摘要（通常传 GITHUB_STEP_SUMMARY）
  --json                  把判定结果 JSON 打印到 stdout
  -h, --help              显示本帮助

退出码：0 正常（含跳过）；1 参数错误 / 缺少 PR 号 / 缺少 repo。`);
}

/**
 * 解析命令行参数。
 *
 * @param {string[]} argv 不含 `node` 与脚本名的参数
 * @returns {object} 选项
 * @throws {Error} 参数缺失 / 取值非法时抛出
 */
export function parseArgs(argv)
{
    const options = {
        event: 'pull_request',
        labels: [],
        draft: false,
        headRepo: '',
        repo: '',
        prNumber: '',
        githubOutput: null,
        summaryFile: null,
        json: false,
        help: false,
    };

    const takeValue = (index, key) =>
    {
        const value = argv[index + 1];

        if (value === undefined || value.startsWith('--'))
        {
            throw new Error(`${key} 需要一个值`);
        }

        return value;
    };

    for (let i = 0; i < argv.length; i++)
    {
        const arg = argv[i];

        switch (arg)
        {
            case '--event':
                {
                    const value = takeValue(i, '--event');

                    if (!PREVIEW_EVENTS.includes(value))
                    {
                        throw new Error(`--event 只能是 ${PREVIEW_EVENTS.join(' / ')}，收到：${value}`);
                    }

                    options.event = value;
                    i++;
                }
                break;

            case '--labels':
                {
                    const value = takeValue(i, '--labels');
                    options.labels = value.split(',').map((label) => label.trim()).filter(Boolean);
                    i++;
                }
                break;

            case '--draft':
                options.draft = parseBoolean(takeValue(i, '--draft'), 'draft');
                i++;
                break;

            case '--head-repo':
                options.headRepo = takeValue(i, '--head-repo');
                i++;
                break;

            case '--repo':
                options.repo = takeValue(i, '--repo');
                i++;
                break;

            case '--pr':
                options.prNumber = takeValue(i, '--pr');
                i++;
                break;

            case '--github-output':
                options.githubOutput = takeValue(i, '--github-output');
                i++;
                break;

            case '--summary-file':
                options.summaryFile = takeValue(i, '--summary-file');
                i++;
                break;

            case '--json':
                options.json = true;
                break;

            case '-h':
            case '--help':
                options.help = true;
                break;

            default:
                throw new Error(`未知参数：${arg}（--help 查看用法）`);
        }
    }

    return options;
}

/**
 * 入口：解析参数 → 判定 → 写 outputs / summary / notice → 返回退出码。
 *
 * @param {string[]} [argv] 参数（默认取 `process.argv.slice(2)`）
 * @returns {number} 退出码
 */
export function main(argv = process.argv.slice(2))
{
    let options;

    try
    {
        options = parseArgs(argv);
    }
    catch (error)
    {
        console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);

        return 1;
    }

    if (options.help)
    {
        printHelp();

        return 0;
    }

    try
    {
        const decision = decidePreviewGate({
            event: options.event,
            labels: options.labels,
            draft: options.draft,
            headRepo: options.headRepo,
            repo: options.repo,
            prNumber: options.prNumber,
        });
        const outputs = toGithubOutputs(decision);

        if (options.githubOutput)
        {
            appendFileSync(options.githubOutput, `run=${outputs.run}\nreason=${outputs.reason}\n`, 'utf8');
        }

        if (options.json)
        {
            console.log(JSON.stringify(decision, null, 2));
        }
        else
        {
            console.log(`PR 预览门禁：run=${outputs.run}（${outputs.reason}）`);

            if (!decision.run)
            {
                console.log(`::notice title=跳过 PR 预览::${outputs.reason}`);
            }
        }

        if (!decision.run && options.summaryFile)
        {
            appendFileSync(options.summaryFile, `${formatSkipSummary(decision)}\n`, 'utf8');
        }

        return 0;
    }
    catch (error)
    {
        console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);

        return 1;
    }
}

// 入口守卫：只有直接运行本文件才执行；被 scripts/test/ import 时不执行。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
{
    process.exitCode = main();
}
