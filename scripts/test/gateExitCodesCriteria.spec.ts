import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * R 族判据的退出码回归（issue #652 · 第四批 · 做法 4）。
 *
 * ## 为什么挑这四个
 *
 * 前三批（PR #657 / #672 / #998）把 R1 / R2 / R3 的**主要**执行者补齐了，但同一族里仍有一批
 * 「判据已进 CI、判据本身却没人守」的脚本：
 *
 * | 脚本 | 规范 | 缺口（补之前） |
 * |---|---|---|
 * | `check-readonly-array-fields.mjs` | R2 / `AGENTS.md` §11.6 | 只有扫描量自证，没有出口码用例——属性维度（#625）与基线冻结都只能靠人读代码 |
 * | `check-register-logic-factory.mjs` | R3 / issue #674 | 有 4 组合成样例自检（同进程），但「判据命中 → `process.exit(1)`」这条接线没人守 |
 * | `check-global-slot-writes.mjs` | R2 / issue #679 | 有判据单测 + 6 条自检，同样没有出口码用例；基线冻结语义无回归 |
 * | `check-strict-packages.mjs` | R6 | 只有扫描量自证；**双向清单**（登记了没开 / 开了没登记）是纯名单判据，最容易漂 |
 *
 * 四者的共同点：`ROOT` 取 `process.cwd()`、只读仓库里的文件与基线，所以 `mkdtempSync` 造一个
 * 合成仓库 + `spawnSync` 跑**真实脚本**就能驱动，不必改生产脚本一行。
 *
 * ## 口径
 *
 * 每组用例都给「该红」与「该绿」两侧，并优先写**负例**（判据被放宽时先红）：
 * 干净源码 exit 0 只能证明「没误报」，违规源码 exit 1 才证明「判据真的会拦住」。
 * 每个断言同时看退出码与**具体文案**——措辞是判据分支的身份证，改坏时能指出是哪一条。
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
 * 子进程输出重定向到临时文件（`stdio: 'pipe'` 在受限沙箱会 `spawn EPERM`，与
 * `gateExitCodes.spec.ts` / `feng3dBarrelExports.spec.ts` 同法）。
 *
 * @param script scripts/ 下的脚本名
 * @param files 合成仓库的文件（相对仓库根 → 内容）
 * @param args 传给脚本的参数
 * @returns 退出码、stdout、stderr
 */
function runGate(script: string, files: Record<string, string>, args: string[] = [])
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
            result = spawnSync(process.execPath, [join(REPO, 'scripts', script), ...args], {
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

/** 只读形状门禁的基线文件名（脚本从 `process.cwd()` 读它） */
const READONLY_BASELINE = 'scripts/readonly-array-fields-baseline.json';

/**
 * 铺一份只读形状门禁的合成仓库底稿。
 *
 * @param files 额外源码文件
 * @param entries 基线里冻结的存量（默认空 = 新增即失败）
 * @returns 相对路径 → 内容
 */
function readonlyFixture(files: Record<string, string>, entries: Record<string, number> = {})
{
    return {
        [READONLY_BASELINE]: `${JSON.stringify({ entries }, null, 4)}\n`,
        ...files,
    };
}

describe('check-readonly-array-fields.mjs 的退出码（R2 / §11.6 只读形状）', () =>
{
    it('属性与数组都只读 → 退出码 0（不误报）', () =>
    {
        const result = runGate('check-readonly-array-fields.mjs', readonlyFixture({
            'packages/p/src/a.ts': [
                'export interface FooLike',
                '{',
                '    readonly a: readonly Foo[];',
                '    readonly b: ReadonlyArray<Foo>;',
                '}',
                '',
            ].join('\n'),
        }));

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('合口径');
    }, 30000);

    it('★ 属性只读、数组可变（T[]）→ 退出码 1（数组维度，#605 / §11.6）', () =>
    {
        const result = runGate('check-readonly-array-fields.mjs', readonlyFixture({
            'packages/p/src/a.ts': 'export interface FooLike\n{\n    readonly a: Foo[];\n}\n',
        }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('新增了不合口径的字段');
        expect(result.stderr).toContain('packages/p/src/a.ts::FooLike.a');
    }, 30000);

    it('★ 非数组字段没写 readonly → 退出码 1（属性维度，#625）', () =>
    {
        const result = runGate('check-readonly-array-fields.mjs', readonlyFixture({
            'packages/p/src/a.ts': 'export interface FooLike\n{\n    n: number;\n}\n',
        }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('packages/p/src/a.ts::FooLike.n');
    }, 30000);

    it('★ 声明了 __type__ 的纯数据接口同样受判据约束 → 退出码 1', () =>
    {
        const result = runGate('check-readonly-array-fields.mjs', readonlyFixture({
            'packages/p/src/a.ts': [
                'export interface Bar',
                '{',
                "    readonly __type__: 'Bar';",
                '    readonly items: Bar[];',
                '}',
                '',
            ].join('\n'),
        }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('packages/p/src/a.ts::Bar.items');
    }, 30000);

    it('★ 写侧形状 Writable* 整类豁免 → 退出码 0（§11.3）', () =>
    {
        const result = runGate('check-readonly-array-fields.mjs', readonlyFixture({
            'packages/p/src/a.ts': 'export interface WritableFooLike\n{\n    a: Foo[];\n}\n',
        }));

        expect(result.status).toBe(0);
    }, 30000);

    it('存量已冻结在基线里的违规 → 退出码 0（新增即失败，存量不红）', () =>
    {
        const result = runGate('check-readonly-array-fields.mjs', readonlyFixture({
            'packages/p/src/a.ts': 'export interface FooLike\n{\n    readonly a: Foo[];\n}\n',
        }, { 'packages/p/src/a.ts::FooLike.a': 1 }));

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('存量 1 处');
    }, 30000);

    it('★ 读不到基线 → 退出码 1（不能把「没有基线」当成零存量）', () =>
    {
        const result = runGate('check-readonly-array-fields.mjs', {
            'packages/p/src/a.ts': 'export interface FooLike\n{\n    readonly a: readonly Foo[];\n}\n',
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('读不到基线');
    }, 30000);
});

describe('check-register-logic-factory.mjs 的退出码（R3 / issue #674：Logic 一律工厂函数）', () =>
{
    it('干净工厂形态 → 退出码 0（不误报）', () =>
    {
        const result = runGate('check-register-logic-factory.mjs', {
            'packages/p/src/a.ts': [
                'export function fooLogic(data: unknown)',
                '{',
                '    return { data };',
                '}',
                "registerLogic('Foo', fooLogic);",
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('registerLogic 工厂形态检查通过');
    }, 30000);

    it('★ class CameraLogic + 把它注册进去 → 退出码 1（class 与「裸 class 标识符」两条判据都命中）', () =>
    {
        const result = runGate('check-register-logic-factory.mjs', {
            'packages/p/src/a.ts': [
                'class CameraLogic',
                '{',
                '    constructor(d: unknown)',
                '    {',
                '        void d;',
                '    }',
                '}',
                "registerLogic('Camera', CameraLogic);",
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Logic 不许再是 class');
        expect(result.stderr).toContain('裸 class 标识符');
    }, 30000);

    it('★ 第二实参带 as 断言 → 退出码 1（断言能绕过任何类型约束）', () =>
    {
        const result = runGate('check-register-logic-factory.mjs', {
            'packages/p/src/a.ts': [
                'export function fooLogic(data: unknown)',
                '{',
                '    return { data };',
                '}',
                "registerLogic('Foo', fooLogic as never);",
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('第二实参带类型断言');
    }, 30000);

    it('★ Logic 实现里出现 `xxxLogicProto`（共享原型）→ 退出码 1', () =>
    {
        const result = runGate('check-register-logic-factory.mjs', {
            'packages/p/src/a.ts': [
                'export function fooLogic(data: unknown)',
                '{',
                '    const proto = fooLogicProto;',
                '    return proto(data);',
                '}',
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('共享原型');
    }, 30000);

    it('★ 已删除 API createLogicProto 出现即失败 → 退出码 1', () =>
    {
        const result = runGate('check-register-logic-factory.mjs', {
            'packages/p/src/a.ts': [
                "import { createLogicProto } from './proto';",
                '',
                'export function fooLogic(data: unknown)',
                '{',
                '    return createLogicProto(data);',
                '}',
                '',
            ].join('\n'),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('createLogicProto 已删除');
    }, 30000);

    it('--self-check：脚本内的 4 组合成样例自检全过 → 退出码 0', () =>
    {
        const result = runGate('check-register-logic-factory.mjs', {}, ['--self-check']);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('判据自检通过');
    }, 30000);
});

/** 全局槽位写门禁的基线文件名（脚本从 `process.cwd()` 读它） */
const SLOT_BASELINE = 'scripts/global-slot-writes-baseline.json';

/**
 * 铺一份全局槽位写门禁的合成仓库底稿。
 *
 * @param files 额外源码文件
 * @param entries 基线里冻结的存量（默认空）
 * @returns 相对路径 → 内容
 */
function slotFixture(files: Record<string, string>, entries: Record<string, number> = {})
{
    return {
        [SLOT_BASELINE]: `${JSON.stringify({ entries }, null, 4)}\n`,
        ...files,
    };
}

describe('check-global-slot-writes.mjs 的退出码（R2 / issue #679：import 不改引擎全局装配）', () =>
{
    it('★ 模块顶层给 FS 槽位赋值 → 退出码 1', () =>
    {
        const result = runGate('check-global-slot-writes.mjs', slotFixture({
            'packages/p/src/a.ts': "import { FS } from './FS';\nclass A {}\nFS.fs = new A();\n",
        }));

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('新增了「给引擎全局槽位赋值」');
        expect(result.stderr).toContain('packages/p/src/a.ts::FS');
    }, 30000);

    it('函数体内装配 → 退出码 0（运行时装配是允许的）', () =>
    {
        const result = runGate('check-global-slot-writes.mjs', slotFixture({
            'packages/p/src/a.ts': "import { FS } from './FS';\nexport function install()\n{\n    FS.fs = makeFS();\n}\n",
        }));

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('没有给引擎全局槽位赋值');
    }, 30000);

    it('名单外的容器 → 退出码 0（判据不扩成「任何模块级属性赋值」）', () =>
    {
        const result = runGate('check-global-slot-writes.mjs', slotFixture({
            'packages/p/src/a.ts': "import { Other } from './Other';\nOther.x = 1;\n",
        }));

        expect(result.status).toBe(0);
    }, 30000);

    it('存量已冻结在基线里的同位置 → 退出码 0', () =>
    {
        const result = runGate('check-global-slot-writes.mjs', slotFixture({
            'packages/p/src/a.ts': "import { FS } from './FS';\nclass A {}\nFS.fs = new A();\n",
        }, { 'packages/p/src/a.ts::FS': 1 }));

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('存量 1 处');
    }, 30000);

    it('★ 读不到基线 → 退出码 1', () =>
    {
        const result = runGate('check-global-slot-writes.mjs', {
            'packages/p/src/a.ts': 'export const a = 1;\n',
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('读不到基线');
    }, 30000);
});

/** R6 包级清单门禁的清单文件名（脚本从 `process.cwd()` 读它） */
const STRICT_MANIFEST = 'scripts/strict-packages.json';

/**
 * 造一个最小 `tsconfig.json`。
 *
 * @param strict `strictNullChecks` 的值
 * @returns JSON 文本
 */
function tsconfig(strict: boolean)
{
    return `${JSON.stringify({ compilerOptions: { strictNullChecks: strict } }, null, 4)}\n`;
}

/**
 * 造一份 R6 包级清单。
 *
 * @param registered `packages` 列表
 * @param exempted `exempted` 表（包名 → 理由）
 * @returns JSON 文本
 */
function strictManifest(registered: string[], exempted: Record<string, string> = {})
{
    return `${JSON.stringify({ packages: registered, exempted }, null, 4)}\n`;
}

describe('check-strict-packages.mjs 的退出码（R6 包级清单双向校验）', () =>
{
    it('登记项都真的开着 → 退出码 0', () =>
    {
        const result = runGate('check-strict-packages.mjs', {
            'packages/a/tsconfig.json': tsconfig(true),
            [STRICT_MANIFEST]: strictManifest(['a']),
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('包级进度一致');
    }, 30000);

    it('★ 登记为已开启、实际却关着（悄悄关回去）→ 退出码 1', () =>
    {
        const result = runGate('check-strict-packages.mjs', {
            'packages/a/tsconfig.json': tsconfig(false),
            [STRICT_MANIFEST]: strictManifest(['a']),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('登记为已开启，但');
    }, 30000);

    it('★ 开了却没登记（进度统计会小看自己）→ 退出码 1', () =>
    {
        const result = runGate('check-strict-packages.mjs', {
            'packages/a/tsconfig.json': tsconfig(true),
            [STRICT_MANIFEST]: strictManifest([]),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('但没登记到 scripts/strict-packages.json');
    }, 30000);

    it('★ 清单里的包已不存在（改名 / 删包后没同步）→ 退出码 1', () =>
    {
        const result = runGate('check-strict-packages.mjs', {
            'packages/a/tsconfig.json': tsconfig(false),
            [STRICT_MANIFEST]: strictManifest(['a', 'nope']),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('在 packages/ 下不存在');
    }, 30000);

    it('★ 豁免清单里的包其实已开着 → 退出码 1（提示移进 packages 列表）', () =>
    {
        const result = runGate('check-strict-packages.mjs', {
            'packages/a/tsconfig.json': tsconfig(true),
            [STRICT_MANIFEST]: strictManifest([], { a: '由独立 strict 配置守' }),
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('已在豁免清单里');
    }, 30000);

    it('tsconfig 带注释与尾逗号（JSONC）也能读到 strictNullChecks → 退出码 0', () =>
    {
        const result = runGate('check-strict-packages.mjs', {
            'packages/a/tsconfig.json': [
                '{',
                '    // 严格空值检查（R6）',
                '    "compilerOptions": {',
                '        "strictNullChecks": true,',
                '    },',
                '}',
                '',
            ].join('\n'),
            [STRICT_MANIFEST]: strictManifest(['a']),
        });

        expect(result.status).toBe(0);
    }, 30000);
});
