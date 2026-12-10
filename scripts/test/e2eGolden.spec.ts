import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * `scripts/check-e2e-golden.mjs` 的判据回归（issue #72）。
 *
 * golden 基线（`.verify/<spec>.ts/*.png`）一旦被 `--update-snapshots` 改写，
 * 必须同步刷新 sha256 清单——否则就是"无声更新"。本文件用真实子进程在临时目录里
 * 跑完整脚本，断言：
 *
 *   - 首次 `--update` 生成清单，随后校验通过；
 *   - 图被修改 / 新增 / 删除而未刷新清单 → exit 1；
 *   - `.verify` 下的非基线产物目录（output / report 等）不纳入清单。
 */
const REPO = process.cwd();
const GATE = join(REPO, 'scripts', 'check-e2e-golden.mjs');
const GOLDEN_A = '.verify/examples.spec.ts/a.png';
const GOLDEN_B = '.verify/webgpuExamples.spec.ts/b.png';

/** 在临时仓库根下写一个文件（自动建父目录）。 */
function writeFile(root: string, rel: string, content: string | Buffer)
{
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
}

/** 在临时仓库里跑门禁，返回退出码与输出。 */
function runGate(root: string, args: string[] = [])
{
    const outFile = join(root, '__stdout.log');
    const errFile = join(root, '__stderr.log');
    const out = openSync(outFile, 'w');
    const err = openSync(errFile, 'w');
    let result;

    try
    {
        result = spawnSync(process.execPath, [GATE, '--root', root, ...args], { cwd: root, stdio: ['ignore', out, err] });
    }
    finally
    {
        closeSync(out);
        closeSync(err);
    }

    return { status: result.status, stdout: readFileSync(outFile, 'utf8'), stderr: readFileSync(errFile, 'utf8') };
}

/** 造一个含两张 golden 基线的临时仓库。 */
function createRepo()
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-golden-gate-'));
    writeFile(root, GOLDEN_A, 'png-a');
    writeFile(root, GOLDEN_B, 'png-b');
    return root;
}

describe('golden 防无声更新门禁（issue #72）', () =>
{
    it('--update 生成清单，之后校验通过', () =>
    {
        const root = createRepo();
        try
        {
            const update = runGate(root, ['--update']);
            expect(update.status).toBe(0);
            expect(readFileSync(join(root, 'scripts/e2e-golden-baseline.json'), 'utf8')).toContain(GOLDEN_A);

            const check = runGate(root);
            expect(check.status).toBe(0);
            expect(check.stdout).toContain('golden 基线未变化');
        }
        finally
        {
            rmSync(root, { recursive: true, force: true });
        }
    }, 30000);

    it('基线被修改但清单未刷新 → exit 1', () =>
    {
        const root = createRepo();
        try
        {
            runGate(root, ['--update']);
            writeFile(root, GOLDEN_A, 'png-a-changed');

            const check = runGate(root);
            expect(check.status).toBe(1);
            expect(check.stderr).toContain('修改 1 个');
        }
        finally
        {
            rmSync(root, { recursive: true, force: true });
        }
    }, 30000);

    it('新增基线未登记 → exit 1', () =>
    {
        const root = createRepo();
        try
        {
            runGate(root, ['--update']);
            writeFile(root, '.verify/examples.spec.ts/new.png', 'png-new');

            const check = runGate(root);
            expect(check.status).toBe(1);
            expect(check.stderr).toContain('新增 1 个');
        }
        finally
        {
            rmSync(root, { recursive: true, force: true });
        }
    }, 30000);

    it('删除基线未登记 → exit 1', () =>
    {
        const root = createRepo();
        try
        {
            runGate(root, ['--update']);
            rmSync(join(root, GOLDEN_B));

            const check = runGate(root);
            expect(check.status).toBe(1);
            expect(check.stderr).toContain('删除 1 个');
        }
        finally
        {
            rmSync(root, { recursive: true, force: true });
        }
    }, 30000);

    it('非基线产物目录（output / report）不纳入清单', () =>
    {
        const root = createRepo();
        try
        {
            writeFile(root, '.verify/output/trace.png', 'noise');
            writeFile(root, '.verify/report/actual.png', 'noise');

            runGate(root, ['--update']);
            const manifest = readFileSync(join(root, 'scripts/e2e-golden-baseline.json'), 'utf8');
            expect(manifest).not.toContain('trace.png');
            expect(manifest).not.toContain('actual.png');
        }
        finally
        {
            rmSync(root, { recursive: true, force: true });
        }
    }, 30000);
});
