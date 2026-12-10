#!/usr/bin/env node
/**
 * R8 视觉回归阈值防漂移门禁（issue #72）。
 *
 * 判据：
 *  1. `e2e/examples.config.ts` 中「放宽项」（maxDiffPixelRatio > 0.01）总数 ≤ 5；
 *  2. 每个放宽项上方 5 行内必须有中文理由注释；
 *  3. `playwright.config.ts` 全局默认 maxDiffPixelRatio 必须存在且 ≤ 0.01。
 *
 * 失败即 exit 1；输出放宽项清单便于 review（golden / 阈值变更必须显式）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const EXAMPLES = resolve(ROOT, 'e2e/examples.config.ts');
const PLAYWRIGHT = resolve(ROOT, 'playwright.config.ts');
const MAX_EXCEPTIONS = 5;
const MAX_DEFAULT = 0.01;

const exampleLines = readFileSync(EXAMPLES, 'utf8').split('\n');
const playwrightText = readFileSync(PLAYWRIGHT, 'utf8');

const exceptions = [];
exampleLines.forEach((line, index) =>
{
    // 只认配置值；`maxDiffPixelRatio?: number`（类型声明）不匹配
    const matched = /maxDiffPixelRatio:\s*([\d.]+)/.exec(line);
    if (!matched) return;

    const value = Number(matched[1]);
    if (!(value > MAX_DEFAULT)) return;

    const context = exampleLines.slice(Math.max(0, index - 5), index).join('\n');
    exceptions.push({ line: index + 1, value, hasChineseReason: /[\u4e00-\u9fa5]/.test(context) });
});

const errors = [];
if (exceptions.length > MAX_EXCEPTIONS)
{
    errors.push(`放宽项 ${exceptions.length} 项，超过上限 ${MAX_EXCEPTIONS}`);
}
for (const exception of exceptions)
{
    if (!exception.hasChineseReason)
    {
        errors.push(`e2e/examples.config.ts:${exception.line} 放宽到 ${exception.value} 但没有中文理由注释`);
    }
}

const globalMatched = /maxDiffPixelRatio:\s*([\d.]+)/.exec(playwrightText);
if (!globalMatched)
{
    errors.push('playwright.config.ts 找不到全局 maxDiffPixelRatio');
}
else if (Number(globalMatched[1]) > MAX_DEFAULT)
{
    errors.push(`全局 maxDiffPixelRatio=${globalMatched[1]} 超过 ${MAX_DEFAULT}`);
}

console.log(`R8 视觉回归阈值：全局 ${globalMatched ? globalMatched[1] : '(缺失)'}；放宽项 ${exceptions.length}/${MAX_EXCEPTIONS}`);
for (const exception of exceptions)
{
    console.log(`  - e2e/examples.config.ts:${exception.line} = ${exception.value}${exception.hasChineseReason ? '（有理由）' : '（缺理由）'}`);
}

if (errors.length)
{
    console.error('\n❌ R8 视觉回归阈值门禁失败：');
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
}
console.log('✅ R8 视觉回归阈值门禁通过');
