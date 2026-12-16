import { Buffer } from './Buffer';

/**
 * 间接计算分发参数。
 *
 * 缓冲区必须包含以下连续的 3 个 32 位无符号整数：
 * - workgroupCountX: number（X 维工作组数量）
 * - workgroupCountY: number（Y 维工作组数量）
 * - workgroupCountZ: number（Z 维工作组数量）
 *
 * @see GPUComputePassEncoder.dispatchWorkgroupsIndirect
 */
export interface DispatchIndirect
{
    /**
     * 数据类型。
     */
    readonly __type__: 'DispatchIndirect';

    /**
     * 包含间接分发参数的缓冲区。
     */
    readonly buffer: Buffer;

    /**
     * 间接缓冲区中的偏移量（字节）。
     *
     * 默认为 0。
     */
    readonly offset?: number;
}
