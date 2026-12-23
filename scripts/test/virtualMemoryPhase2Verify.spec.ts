import { describe, expect, it } from 'vitest';
import { evaluateCaseErrorChecks } from '../verify-virtual-mesh-virtual-memory-phase2.mjs';

/**
 * #1059 Phase 2 浏览器验收脚本回归：
 * requestFailed 不能只写入 detail——失败请求必须让 zeroErrors 与独立 zeroRequestFailures 检查同时失败。
 */
function cleanCase()
{
    return {
        name: 'vm-on',
        consoleErrors: [] as string[],
        pageErrors: [] as string[],
        requestFailed: [] as string[],
        diagnostics: {
            consoleErrors: [] as string[],
            pageErrors: [] as string[],
            validationErrors: [] as string[],
        },
    };
}

describe('verify-virtual-mesh-virtual-memory-phase2 错误检查', () =>
{
    it('无错误用例的 zeroErrors 与 zeroRequestFailures 均通过', () =>
    {
        const checks = evaluateCaseErrorChecks(cleanCase());

        expect(checks.zeroErrors.pass).toBe(true);
        expect(checks.zeroRequestFailures.pass).toBe(true);
        expect(checks.zeroErrors.detail).toContain('requestFailed=[]');
    });

    it('失败请求必须使 zeroErrors 与 zeroRequestFailures 检查失败', () =>
    {
        const caseResult = cleanCase();

        caseResult.requestFailed.push('http://127.0.0.1:3057/missing.vwp1 net::ERR_ABORTED');
        const checks = evaluateCaseErrorChecks(caseResult);

        expect(checks.zeroErrors.pass).toBe(false);
        expect(checks.zeroRequestFailures.pass).toBe(false);
        expect(checks.zeroErrors.detail).toContain('net::ERR_ABORTED');
        expect(checks.zeroRequestFailures.detail).toContain('net::ERR_ABORTED');
    });

    it('console/page/validation 错误仍分别使 zeroErrors 失败', () =>
    {
        const consoleCase = cleanCase();

        consoleCase.consoleErrors.push('console error');
        expect(evaluateCaseErrorChecks(consoleCase).zeroErrors.pass).toBe(false);
        expect(evaluateCaseErrorChecks(consoleCase).zeroRequestFailures.pass).toBe(true);

        const diagnosticCase = cleanCase();

        diagnosticCase.diagnostics.validationErrors.push('validation error');
        expect(evaluateCaseErrorChecks(diagnosticCase).zeroErrors.pass).toBe(false);
    });
});
