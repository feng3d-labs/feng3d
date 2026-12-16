/**
 * TSL 原子计数器辅助：`@feng3d/tsl` 的 `storageBuffer({ atomic: true })` 只支持单值
 * `atomic<u32>` 形态；虚拟几何 cull 需要在 `array<atomic<u32>, 32>` 上按下标原子累加
 * （4 个桶计数 + 可见三角形 + 剔除统计 + LOD 直方图）。
 *
 * 这里不修改 `@feng3d/tsl`：沿用其 `UInt` 表达式对象 + `dependencies` 机制，直接生成
 * `atomicAdd(&name[index], value)` 表达式，依赖里带上计数器 buffer 与下标/值表达式，
 * 使 TSL 依赖分析仍能生成 `var<storage, read_write> counters: array<atomic<u32>, N>;` 声明。
 * 生成的 WGSL 由 `test/shaders.spec.ts` 断言（含 `wgsl_reflect` 反射）。
 */
import { UInt, storageBuffer, uint } from '@feng3d/tsl';
import type { StorageBuffer } from '@feng3d/tsl';

export type AtomicUintArray = StorageBuffer<UInt>;

/** 声明 `array<atomic<u32>, length>` 形态的只写/读写 storage buffer。 */
export function createAtomicUintArray(name: string, binding: number, length: number, group = 0): AtomicUintArray
{
    return storageBuffer(name, {
        elementType: uint,
        access: 'read_write',
        group,
        binding,
        atomic: true,
        length,
    }) as unknown as AtomicUintArray;
}

function renderIndex(index: UInt | number): string
{
    return typeof index === 'number' ? `${index}` : index.toWGSL();
}

function renderValue(value: UInt | number): string
{
    return typeof value === 'number' ? `${Math.floor(value)}u` : value.toWGSL();
}

function collectDeps(counters: AtomicUintArray, index: UInt | number, value?: UInt | number): unknown[]
{
    const deps: unknown[] = [counters];

    if (typeof index !== 'number') deps.push(index);
    if (value !== undefined && typeof value !== 'number') deps.push(value);

    return deps;
}

/**
 * 生成 `atomicAdd(&name[index], value)` 表达式（返回累加前的旧值）。
 *
 * 作为表达式使用（如 `const old = let_('idx', atomicAddAt(counters, bucket, 1))`），
 * 语句由外层 `let_`/`assign` 负责收集。
 */
export function atomicAddAt(counters: AtomicUintArray, index: UInt | number, value: UInt | number = 1): UInt
{
    const result = new UInt();
    const code = () => `atomicAdd(&${counters.name}[${renderIndex(index)}], ${renderValue(value)})`;

    result.toGLSL = code;
    result.toWGSL = code;
    result.dependencies = collectDeps(counters, index, value) as never[];

    return result;
}

/** 生成 `atomicLoad(&name[index])` 表达式。 */
export function atomicLoadAt(counters: AtomicUintArray, index: UInt | number): UInt
{
    const result = new UInt();
    const code = () => `atomicLoad(&${counters.name}[${renderIndex(index)}])`;

    result.toGLSL = code;
    result.toWGSL = code;
    result.dependencies = collectDeps(counters, index) as never[];

    return result;
}
