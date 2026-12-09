import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * R3 门禁 `check-imperative-construction.mjs` 的判据回归（issue #586）。
 *
 * 原判据是「名字在纯数据类名单里 + 文件里有同名导入」——**不看导入来源**，
 * 于是「本地 class 与纯数据类同名」会被误报（cornell 的 `Scene` 就是这么被误判的，
 * 当时靠把本地 class 改名规避）。issue #586 要求判据改成「按导入来源区分」：
 *
 *   - 来源是 `@feng3d/*`（或裸名 `feng3d`）/ 仓库内 `packages/<pkg>/src/...` → 仍报（真违规）；
 *   - 来源是本地相对路径（如 `./scene`，指向示例自己的 class）→ 不报（不再误报）；
 *   - **同名但没有任何导入**（文件内自己声明的 class）→ 不报（原判据就不报，不能回退）。
 *
 * 本文件用真实子进程在 mkdtempSync 造的临时仓库里跑完整脚本、断言退出码：
 * 「误报不再」那条在改前是红的（旧脚本 exit 1），这是 issue #586 的复现；
 * 「真违规仍报」那几条是严格性哨兵——把来源判定改宽到「什么都不报」时它们先红。
 */
const REPO = process.cwd();
const GATE = join(REPO, 'scripts', 'check-imperative-construction.mjs');
const BASELINE = 'scripts/imperative-construction-baseline.json';

/**
 * 临时仓库里的纯数据类名单来源（与 `gen-objectview-schema.mjs` 同源）。
 *
 * 脚本读的是这份产物的 `DATA_TYPE_SCHEMA` 顶层键，因此临时仓库必须有它；
 * 只放本 spec 用到的 3 个名字，避免测试依赖真实 schema 的规模。
 */
const SCHEMA = [
    'export const DATA_TYPE_SCHEMA = {',
    "    'CubeGeometry': {},",
    "    'Scene': {},",
    "    'Vector3': {},",
    '};',
    '',
].join('\n');

/** 各脚本自带的存量基线：本 spec 测「基线外新增」，写空基线 */
const FILES: Record<string, string> = {
    'packages/editor/src/vue-app/objectview/generated/dataTypeSchema.ts': SCHEMA,
    [BASELINE]: '{\n    "entries": {}\n}\n',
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
 * 造一个最小临时仓库跑 R3 门禁，返回退出码与输出。
 *
 * 子进程输出**重定向到临时文件**（而不是 `stdio: 'pipe'` + `encoding`）：两者语义等价，
 * 但 pipe 在受限环境（禁止命名管道的沙箱）会直接 `spawn EPERM`，整套门禁测试都无法运行。
 *
 * @param files 探针文件（相对仓库根 → 内容）
 * @returns 退出码与合并后的输出
 */
function runGate(files: Record<string, string>)
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-r3-gate-'));
    const outFile = join(root, '__stdout.log');
    const errFile = join(root, '__stderr.log');

    try
    {
        for (const [rel, content] of Object.entries({ ...FILES, ...files })) writeFile(root, rel, content);

        const out = openSync(outFile, 'w');
        const err = openSync(errFile, 'w');
        let result;

        try
        {
            result = spawnSync(process.execPath, [GATE], { cwd: root, stdio: ['ignore', out, err] });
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

describe('R3 判据按导入来源区分（issue #586）', () =>
{
    it('本地 class 与纯数据类同名、从本地相对路径导入 → 退出码 0（不再误报）', () =>
    {
        const result = runGate({
            'packages/webgpu/examples/src/webgpu/cornell/scene.ts': 'export default class Scene {}\n',
            'packages/webgpu/examples/src/webgpu/cornell/index.ts': [
                "import Scene from './scene';",
                '',
                'export const scene = new Scene();',
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('无对纯数据类的');
    }, 30000);

    it('本地 class 同名、以 named 相对路径导入 → 退出码 0（不再误报）', () =>
    {
        const result = runGate({
            'packages/feng3d/examples/src/localScene.ts': 'export class Scene {}\n',
            'packages/feng3d/examples/src/probe.ts': [
                "import { Scene } from './localScene';",
                '',
                'export const scene = new Scene();',
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('无对纯数据类的');
    }, 30000);

    it('文件内自己声明同名 class（无任何导入）→ 退出码 0（原判据口径不能回退）', () =>
    {
        const result = runGate({
            'packages/feng3d/examples/src/probe.ts': [
                'class Scene {}',
                '',
                'export const scene = new Scene();',
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('无对纯数据类的');
    }, 30000);

    it('★ 真违规：从 @feng3d/math 导入 Vector3 后 new Vector3() → 退出码 1', () =>
    {
        const result = runGate({
            'packages/feng3d/examples/src/probe.ts': [
                "import { Vector3 } from '@feng3d/math';",
                '',
                'export const v = new Vector3();',
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('新增了对纯数据类的');
        expect(result.stderr).toContain('probe.ts::Vector3');
    }, 30000);

    it('★ 别名也按来源判：import { Vector3 as V3 } from @feng3d/math + new V3() → 退出码 1', () =>
    {
        const result = runGate({
            'packages/feng3d/examples/src/probe.ts': [
                "import { Vector3 as V3 } from '@feng3d/math';",
                '',
                'export const v = new V3();',
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('probe.ts::Vector3');
    }, 30000);

    it('★ 默认导入引擎包后 new 同名类 → 退出码 1（默认导入也要按来源判）', () =>
    {
        const result = runGate({
            'packages/feng3d/examples/src/probe.ts': [
                "import CubeGeometry from 'feng3d';",
                '',
                'export const g = new CubeGeometry();',
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('probe.ts::CubeGeometry');
    }, 30000);

    it('★ 相对路径指向仓库内 packages/<pkg>/src 的模块 → 退出码 1（路径来源同样算引擎侧）', () =>
    {
        const result = runGate({
            'packages/feng3d/examples/src/probe.ts': [
                "import { Scene } from '../../src/scene/Scene';",
                '',
                'export const scene = new Scene();',
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('probe.ts::Scene');
    }, 30000);

    it('第三方裸模块名来源同名类 → 退出码 0（引擎侧来源之外的导入不算纯数据来源）', () =>
    {
        const result = runGate({
            'packages/feng3d/examples/src/probe.ts': [
                "import { Vector3 } from 'some-third-party';",
                '',
                'export const v = new Vector3();',
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('无对纯数据类的');
    }, 30000);
});
