/**
 * #1059 Phase F-B Phase 2a：GPU 虚拟地址 / 多级页表查表着色器（TSL 单源生成 WGSL）。
 *
 * 如实边界：WebGPU 无硬件虚拟地址，本 shader 不清解引用 GPU 指针，只读取页表 storage buffer
 * （`array<u32>`，布局与 Phase 1 序列化逐字节一致：每页表页 1024 词，每条 PTE 2 词 =
 * `u32 target` + `u32 meta`），按 48-bit VA 的 4 级 × 9-bit 索引逐级查表：
 * - `vmPageTable`（binding 0）：GPU 页表缓冲，根表索引 0 位于偏移 0；
 * - `vmLookupRequests`（binding 1）：每查询 2 个 u32（`vaLo=bits0..31`、`vaHi=bits32..47`）；
 * - `vmLookupResults`（binding 2）：每查询 4 个 u32（`physicalPage`、`meta`、`status`、`leafTableIndex`）；
 * - `vmPageTableLookupUniforms`（binding 3）：`params = (queryCount, maxTables, 0, 0)`；
 * - `status`：0=unmapped（路径上 valid bit=0）、1=valid、2=out-of-bounds（页表索引 ≥ maxTables）。
 *
 * 越界保护：每级页表索引在解引用前检查 `< maxTables`，中间 PTE target 也检查 `< maxTables`；
 * 不依赖 bounds-checking 扩展，可在 WebGPU 1.0 Core 上编译运行。
 */
import {
    assign,
    builtin,
    compute,
    if_,
    let_,
    select,
    storageBuffer,
    struct,
    uint,
    uniform,
    uvec3,
    uvec4,
    var_,
} from '@feng3d/tsl';
import type { StructMembers, StructType } from '@feng3d/tsl';

/** 查表 uniform 结构体（16 B，与 `VM_PAGE_TABLE_SHADER_LAYOUT.uniforms` 对应）。 */
export function vmPageTableLookupUniformsStruct(): StructType<StructMembers>
{
    return struct('VmPageTableLookupUniforms', {
        /** x=queryCount、y=maxTables、z/w 保留 0 */
        params: uvec4,
    });
}

/** 查表着色器绑定布局（group 0，共 3 个 storage + 1 个 uniform）。 */
export const VM_PAGE_TABLE_SHADER_LAYOUT = {
    group: 0,
    pageTable: { group: 0, binding: 0 },
    requests: { group: 0, binding: 1 },
    results: { group: 0, binding: 2 },
    uniforms: { group: 0, binding: 3 },
} as const;

/** 单条查表结果的 u32 词数（physicalPage/meta/status/leafTableIndex）。 */
export const VM_PAGE_TABLE_RESULT_WORDS = 4;

/** 单条查表请求的 u32 词数（vaLo/vaHi）。 */
export const VM_PAGE_TABLE_REQUEST_WORDS = 2;

/**
 * 构建页表查表 compute 着色器 WGSL（TSL 单源）。
 *
 * 每线程处理一个查询（workgroupSize 默认 64）；宿主按 `ceil(queryCount / workgroupSize)` 分派。
 * 输出结果逐字段与 `GPU/virtual-page-table.ts` 的 `decodeGpuPageTableLookup` 一致。
 *
 * @param workgroupSize 工作组大小（默认 64）
 */
export function buildVmPageTableLookupShader(workgroupSize = 64): string
{
    const wg = Math.max(1, Math.floor(workgroupSize));
    const Uniforms = vmPageTableLookupUniformsStruct();
    const u = Uniforms(uniform('vmPageTableLookupUniforms', 0, 3)) as any;
    const pageTable = storageBuffer('vmPageTable', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 0,
    });
    const requests = storageBuffer('vmLookupRequests', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 1,
    });
    const results = storageBuffer('vmLookupResults', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 2,
    });
    const grid = uvec3(builtin('global_invocation_id'));

    return compute('main', [wg], () =>
    {
        const q = let_('q', grid.x);

        if_(q.lessThan(u.params.x), () =>
        {
            const reqBase = let_('reqBase', q.multiply(uint(2)));
            const vaLo = let_('vaLo', requests.index(reqBase) as any);
            const vaHi = let_('vaHi', requests.index(reqBase.add(uint(1))) as any);
            const maxTables = let_('maxTables', u.params.y as any);
            // 48-bit VA 拆 4 级 × 9-bit 索引（与 Phase 1 splitVaIndices 一致：L0 根 → L3 叶）
            const i0 = let_('i0', vaHi.shiftRight(7).bitAnd(uint(0x1ff)));
            const i1 = let_('i1', vaLo.shiftRight(30).bitOr(vaHi.shiftLeft(2)).bitAnd(uint(0x1ff)));
            const i2 = let_('i2', vaLo.shiftRight(21).bitAnd(uint(0x1ff)));
            const i3 = let_('i3', vaLo.shiftRight(12).bitAnd(uint(0x1ff)));
            const tableIndex = var_('tableIndex', uint(0) as any) as any;
            const status = var_('status', uint(1) as any) as any;
            const physicalPage = var_('physicalPage', uint(0) as any) as any;
            const leafMeta = var_('leafMeta', uint(0) as any) as any;
            const leafTableIndex = var_('leafTableIndex', uint(0xffffffff) as any) as any;
            const entryIndices = [i0, i1, i2, i3];

            for (let level = 0; level < 4; level++)
            {
                const entryIndex = entryIndices[level];

                if_(status.equals(uint(1)), () =>
                {
                    if_(tableIndex.lessThan(maxTables), () =>
                    {
                        const base = let_(
                            `pteBase${level}`,
                            tableIndex.multiply(uint(1024)).add(entryIndex.multiply(uint(2))),
                        );
                        const target = let_(`pteTarget${level}`, pageTable.index(base) as any);
                        const meta = let_(`pteMeta${level}`, pageTable.index(base.add(uint(1))) as any);

                        if_(meta.bitAnd(uint(1)).equals(uint(0)), () =>
                        {
                            assign(status as never, uint(0) as never);
                        }).else(() =>
                        {
                            if (level < 3)
                            {
                                if_(target.lessThan(maxTables), () =>
                                {
                                    assign(tableIndex as never, target as never);
                                }).else(() =>
                                {
                                    assign(status as never, uint(2) as never);
                                });
                            }
                            else
                            {
                                assign(physicalPage as never, target as never);
                                assign(leafMeta as never, meta as never);
                                assign(leafTableIndex as never, tableIndex as never);
                            }
                        });
                    }).else(() =>
                    {
                        assign(status as never, uint(2) as never);
                    });
                });
            }

            const outBase = let_('outBase', q.multiply(uint(4)));
            const isValid = let_('isValid', status.equals(uint(1)));

            assign(results.index(outBase) as never, select(isValid, physicalPage, uint(0)) as never);
            assign(results.index(outBase.add(uint(1))) as never, select(isValid, leafMeta, uint(0)) as never);
            assign(results.index(outBase.add(uint(2))) as never, status as never);
            assign(results.index(outBase.add(uint(3))) as never, select(isValid, leafTableIndex, uint(0xffffffff)) as never);
        });
    }).toWGSL();
}
