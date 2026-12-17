#!/usr/bin/env node
/**
 * R8 视觉回归阈值防漂移门禁（issue #72）。
 *
 * 覆盖仓库里**全部**视觉回归阈值来源，防止任何一处被悄悄放宽：
 *
 *  1. 主集 `e2e/examples.config.ts`：放宽项（maxDiffPixelRatio > 0.01）≤ 5，
 *     且每项上方必须有中文理由注释；
 *  2. webgpu 独立套件 `e2e/webgpuExamples.config.ts`：放宽项 ≤ 1（当前仅 `worker`：
 *     OffscreenCanvas 由 Worker 驱动，页面级 freeze 补丁进不去），每项同样必须有中文理由；
 *  3. 虚拟几何示例套件 `e2e/virtualMesh.config.ts`（M2 #1063）：放宽项 ≤ 1，每项必须有中文理由；
 *     该文件必须存在且至少登记 1 个页面（防止删掉配置后门禁平凡通过）；
 *  4. 全局默认：`playwright.config.ts` 的 maxDiffPixelRatio 必须存在且 ≤ 0.01；
 *     `e2e/playwright.webgpu-examples.config.ts` 的默认必须是严格 0（maxDiffPixels: 0）
 *     或比例 ≤ 0.01。
 *
 * 失败即 exit 1；输出放宽项清单便于 review（golden / 阈值变更必须显式）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = process.cwd();
const MAX_DEFAULT = 0.01;
const MAX_MAIN_EXCEPTIONS = 5;
const MAX_WEBGPU_EXCEPTIONS = 1;
const MAX_VM_EXCEPTIONS = 1;
const REASON_LOOKBACK = 6;

const MAIN_CONFIG = resolve(ROOT, 'e2e/examples.config.ts');
const WEBGPU_CONFIG = resolve(ROOT, 'e2e/webgpuExamples.config.ts');
const VM_CONFIG = resolve(ROOT, 'e2e/virtualMesh.config.ts');
const PLAYWRIGHT_CONFIG = resolve(ROOT, 'playwright.config.ts');
const WEBGPU_PLAYWRIGHT_CONFIG = resolve(ROOT, 'e2e/playwright.webgpu-examples.config.ts');

/** 从配置文件里收集 `maxDiffPixelRatio: <数字>` 形式的覆盖项。 */
function collectOverrides(filePath)
{
    const lines = readFileSync(filePath, 'utf8').split('\n');
    const overrides = [];
    lines.forEach((line, index) =>
    {
        // 只认配置值；`maxDiffPixelRatio?: number` / `maxDiffPixelRatio: number` 类型声明不匹配
        const matched = /maxDiffPixelRatio:\s*([\d.]+)/.exec(line);
        if (!matched) return;

        const value = Number(matched[1]);
        if (!(value > MAX_DEFAULT)) return;

        const context = lines.slice(Math.max(0, index - REASON_LOOKBACK), index).join('\n');
        overrides.push({
            line: index + 1,
            value,
            hasChineseReason: /[\u4e00-\u9fa5]/.test(context),
        });
    });
    return overrides;
}

/** 校验一组放宽项：数量上限 + 中文理由。 */
function checkOverrides(label, overrides, maxExceptions, errors)
{
    if (overrides.length > maxExceptions)
    {
        errors.push(`${label} 放宽项 ${overrides.length} 项，超过上限 ${maxExceptions}`);
    }
    for (const override of overrides)
    {
        if (!override.hasChineseReason)
        {
            errors.push(`${label} 第 ${override.line} 行放宽到 ${override.value} 但没有中文理由注释`);
        }
    }
}

const errors = [];
const mainOverrides = collectOverrides(MAIN_CONFIG);
const webgpuOverrides = collectOverrides(WEBGPU_CONFIG);
let vmOverrides = [];

checkOverrides('e2e/examples.config.ts', mainOverrides, MAX_MAIN_EXCEPTIONS, errors);
checkOverrides('e2e/webgpuExamples.config.ts', webgpuOverrides, MAX_WEBGPU_EXCEPTIONS, errors);

// ---- 虚拟几何示例套件（M2 #1063）----
if (!existsSync(VM_CONFIG))
{
    errors.push('缺少 e2e/virtualMesh.config.ts（虚拟几何视觉回归清单）');
}
else
{
    vmOverrides = collectOverrides(VM_CONFIG);
    checkOverrides('e2e/virtualMesh.config.ts', vmOverrides, MAX_VM_EXCEPTIONS, errors);
    const vmText = readFileSync(VM_CONFIG, 'utf8');
    if (!/export const VIRTUAL_MESH_PAGES\s*:\s*readonly VirtualMeshPageSpec\[\]\s*=\s*\[[\s\S]*?name:\s*'[^']+'/.test(vmText))
    {
        errors.push('e2e/virtualMesh.config.ts 未登记任何页面（VIRTUAL_MESH_PAGES 为空）');
    }
}

// ---- 全局默认 ----
const playwrightText = readFileSync(PLAYWRIGHT_CONFIG, 'utf8');
const globalMatched = /maxDiffPixelRatio:\s*([\d.]+)/.exec(playwrightText);
if (!globalMatched)
{
    errors.push('playwright.config.ts 找不到全局 maxDiffPixelRatio');
}
else if (Number(globalMatched[1]) > MAX_DEFAULT)
{
    errors.push(`playwright.config.ts 全局 maxDiffPixelRatio=${globalMatched[1]} 超过 ${MAX_DEFAULT}`);
}

const webgpuPlaywrightText = readFileSync(WEBGPU_PLAYWRIGHT_CONFIG, 'utf8');
const webgpuStrict = /maxDiffPixels:\s*0\b/.test(webgpuPlaywrightText);
const webgpuRatioMatched = /maxDiffPixelRatio:\s*([\d.]+)/.exec(webgpuPlaywrightText);
if (!webgpuStrict && (!webgpuRatioMatched || Number(webgpuRatioMatched[1]) > MAX_DEFAULT))
{
    errors.push('e2e/playwright.webgpu-examples.config.ts 默认容差必须是 maxDiffPixels: 0 或 maxDiffPixelRatio ≤ 0.01');
}

// ---- 输出清单（供 review 直接核对） ----
console.log(`R8 视觉回归阈值：全局 ${globalMatched ? globalMatched[1] : '(缺失)'}；`
    + `主集放宽项 ${mainOverrides.length}/${MAX_MAIN_EXCEPTIONS}；`
    + `webgpu 套件放宽项 ${webgpuOverrides.length}/${MAX_WEBGPU_EXCEPTIONS}；`
    + `virtual-mesh 套件放宽项 ${vmOverrides.length}/${MAX_VM_EXCEPTIONS}`);
for (const override of mainOverrides)
{
    console.log(`  - e2e/examples.config.ts:${override.line} = ${override.value}${override.hasChineseReason ? '（有理由）' : '（缺理由）'}`);
}
for (const override of webgpuOverrides)
{
    console.log(`  - e2e/webgpuExamples.config.ts:${override.line} = ${override.value}${override.hasChineseReason ? '（有理由）' : '（缺理由）'}`);
}
for (const override of vmOverrides)
{
    console.log(`  - e2e/virtualMesh.config.ts:${override.line} = ${override.value}${override.hasChineseReason ? '（有理由）' : '（缺理由）'}`);
}

if (errors.length)
{
    console.error('\n❌ R8 视觉回归阈值门禁失败：');
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
}
console.log('✅ R8 视觉回归阈值门禁通过');
