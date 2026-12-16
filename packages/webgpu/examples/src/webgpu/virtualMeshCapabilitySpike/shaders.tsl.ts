/**
 * #1054 @feng3d/webgpu 能力适配 spike 的 TSL 着色器。
 *
 * 全部着色器均由 @feng3d/tsl 生成 WGSL（AGENTS.md §9 单源要求），
 * 用于验证：
 * - T1：group(0) 内 8 个 storage buffer（bindings 1..8）+ group(1) 内 1 个 storage buffer；
 * - T2/T4：compute 写入 drawArgs（5 个 u32）与 dispatchArgs（3 个 u32）间接参数；
 * - T3：dispatchWorkgroupsIndirect 消费 dispatchArgs，并由 group(1) 只读 storage 读取上一阶段输出；
 * - 渲染：DrawIndexedIndirect 实例化绘制查询（无任何 storage 绑定，仅顶点属性 + instance_index）。
 *
 * 本文件为独立编写，未拷贝 webgpu-virtual-mesh 代码（仅借鉴其 ≤8 storage、间接参数布局等公开思路/约束）。
 */
import { UInt, assign, attribute, builtin, compute, float, fragment, gl_Position, if_, let_, return_, storageBuffer, struct, uint, uniform, uvec3, varying, vec2, vec4, vertex } from '@feng3d/tsl';

type UIntValue = ReturnType<typeof uint>;

export interface CapabilitySpikeShaders
{
    /** T4 每帧重置：清空 drawArgs / dispatchArgs / counters，并把 probeB 填为哨兵值。 */
    reset: string;
    /** T1/T2/T4 主计算：8 个 group(0) storage + 1 个 group(1) storage。 */
    cull: string;
    /** T3 间接分发：由 dispatchWorkgroupsIndirect 驱动，消费 group(1) 只读 storage。 */
    indirectDispatch: string;
    /** T2 渲染：DrawIndexedIndirect + instance_index 铺开彩色四边形。 */
    render: { vertex: string; fragment: string };
}

let cachedShaders: CapabilitySpikeShaders | null = null;

/**
 * 获取能力适配 spike 的全部 WGSL 着色器（懒构建 + 缓存，模块顶层无副作用）。
 */
export function getCapabilitySpikeShaders(): CapabilitySpikeShaders
{
    if (cachedShaders === null)
    {
        cachedShaders = {
            reset: buildReset(),
            cull: buildCull(),
            indirectDispatch: buildIndirectDispatch(),
            render: buildRender(),
        };
    }

    return cachedShaders;
}

function buildReset(): string
{
    const drawArgs = storageBuffer('drawArgs', { elementType: uint, access: 'read_write', group: 0, binding: 2 });
    const dispatchArgs = storageBuffer('dispatchArgs', { elementType: uint, access: 'read_write', group: 0, binding: 3 });
    const counters = storageBuffer('counters', { elementType: uint, access: 'read_write', group: 0, binding: 4 });
    const probeB = storageBuffer('probeB', { elementType: uint, access: 'read_write', group: 0, binding: 5 });
    const grid = uvec3(builtin('global_invocation_id'));

    return compute('main', [64], () =>
    {
        const gid = let_('gid', grid.x);

        assign(probeB.index(gid), uint(0xDEADBEEF));

        if_(gid.lessThan(uint(5)), () =>
        {
            assign(drawArgs.index(gid), uint(0));
        });
        if_(gid.lessThan(uint(3)), () =>
        {
            assign(dispatchArgs.index(gid), uint(0));
        });
        // 只清每帧计数 counters[0]；counters[1] 是跨帧累计值，不能清零。
        if_(gid.equals(uint(0)), () =>
        {
            assign(counters.index(0), uint(0));
        });
    }).toWGSL();
}

function buildCull(): string
{
    const SpikeParams = struct('SpikeParams', {
        frame: uint,
        instanceCount: uint,
        capacity: uint,
        seed: uint,
    });
    const params = SpikeParams(uniform('params', 0, 0)) as unknown as {
        frame: UIntValue;
        instanceCount: UIntValue;
        capacity: UIntValue;
        seed: UIntValue;
    };

    // group(0)：params(0) + 8 个 storage（1..8），严格落在 WebGPU 1.0 Core 默认上限内。
    const dataA = storageBuffer('dataA', { elementType: uint, access: 'read_write', group: 0, binding: 1 });
    const drawArgs = storageBuffer('drawArgs', { elementType: uint, access: 'read_write', group: 0, binding: 2 });
    const dispatchArgs = storageBuffer('dispatchArgs', { elementType: uint, access: 'read_write', group: 0, binding: 3 });
    const counters = storageBuffer('counters', { elementType: uint, access: 'read_write', group: 0, binding: 4 });
    const probeB = storageBuffer('probeB', { elementType: uint, access: 'read_write', group: 0, binding: 5 });
    const extraA = storageBuffer('extraA', { elementType: uint, access: 'read_write', group: 0, binding: 6 });
    const extraB = storageBuffer('extraB', { elementType: uint, access: 'read_write', group: 0, binding: 7 });
    const extraC = storageBuffer('extraC', { elementType: uint, access: 'read_write', group: 0, binding: 8 });
    // group(1)：第 9 个 storage 绑定，验证多 bind group 与反射布局。
    const group1Data = storageBuffer('group1Data', { elementType: uint, access: 'read_write', group: 1, binding: 0 });

    const grid = uvec3(builtin('global_invocation_id'));

    return compute('main', [64], () =>
    {
        const gid = let_('gid', grid.x);

        // T1：动态 storage 数组，每帧对 [0, capacity) 递增 1（扩容后新缓冲由 CPU 重置为 i*10）。
        if_(gid.lessThan(params.capacity), () =>
        {
            const current = let_('current', dataA.index(gid));

            assign(dataA.index(gid), current.add(uint(1)));
        });

        // 其余 6 个 group(0) storage 与 1 个 group(1) storage 均实际读写，确保反射/绑定/管线全部生效。
        assign(extraA.index(gid), gid.add(uint(7)));
        assign(extraB.index(gid), params.frame.add(gid));
        assign(extraC.index(gid), params.seed.add(gid.multiply(uint(2))));
        assign(group1Data.index(gid), uint(100).add(gid));
        // probeB[63] 仅用于保持第 8 个 storage 绑定被静态使用；indirect dispatch 测试只写 [0, 12)。
        if_(gid.equals(uint(63)), () =>
        {
            assign(probeB.index(63), params.frame);
        });

        // gid==0：写 T2/T3 间接参数、T4 计数与累计帧计数。
        if_(gid.equals(uint(0)), () =>
        {
            // T4：reset pass 已把 counters 清零；本 pass 只做 +1。若 reset 失效会跨帧累积。
            const resetCounter = let_('resetCounter', counters.index(0));

            assign(counters.index(0), resetCounter.add(uint(1)));
            const previous = let_('previous', counters.index(1));

            assign(counters.index(1), previous.add(uint(1)));
            assign(counters.index(2), params.frame.add(uint(1)));
            assign(counters.index(3), params.instanceCount);

            // T2：drawIndexedIndirect 参数 [indexCount, instanceCount, firstIndex, baseVertex, firstInstance=0]。
            assign(drawArgs.index(0), uint(6));
            assign(drawArgs.index(1), params.instanceCount);
            assign(drawArgs.index(2), uint(0));
            assign(drawArgs.index(3), uint(0));
            assign(drawArgs.index(4), uint(0));

            // T3：dispatchWorkgroupsIndirect 参数 [ceil(instanceCount/4), 1, 1]。
            const workgroupsX = let_('workgroupsX', params.instanceCount.add(uint(3)).divide(uint(4)));

            assign(dispatchArgs.index(0), workgroupsX);
            assign(dispatchArgs.index(1), uint(1));
            assign(dispatchArgs.index(2), uint(1));
        });
    }).toWGSL();
}

function buildIndirectDispatch(): string
{
    const probeB = storageBuffer('probeB', { elementType: uint, access: 'read_write', group: 0, binding: 0 });
    // 读上一 compute pass（cull）写入的 group(1) 只读 storage，验证跨 pass 顺序。
    const extraA = storageBuffer('extraA', { elementType: uint, access: 'read', group: 1, binding: 0 });
    const grid = uvec3(builtin('global_invocation_id'));

    return compute('main', [4], () =>
    {
        const gid = let_('gid', grid.x);

        if_(gid.lessThan(uint(64)), () =>
        {
            const base = let_('base', extraA.index(gid));

            assign(probeB.index(gid), base.add(uint(5000)));
        });
    }).toWGSL();
}

function buildRender(): { vertex: string; fragment: string }
{
    const position = vec2(attribute('position', 0));
    const instance = uint(builtin('gl_InstanceID'));
    const v_color = vec4(varying('color', 0));

    const vertexShader = vertex('main', () =>
    {
        const col = let_('col', instance.modulo(uint(4)));
        const row = let_('row', instance.divide(uint(4)));
        const x = let_('x', float(col).subtract(float(1.5)).multiply(float(0.36)).add(position.x.multiply(float(0.14))));
        const y = let_('y', float(1.5).subtract(float(row)).multiply(float(0.36)).add(position.y.multiply(float(0.14))));

        gl_Position.assign(vec4(x, y, float(0.0), float(1.0)));
        v_color.assign(vec4(
            float(0.25).add(float(col).multiply(float(0.22))),
            float(0.25).add(float(row).multiply(float(0.22))),
            float(0.85),
            float(1.0),
        ));
    });

    const fragmentShader = fragment('main', () =>
    {
        return_(v_color);
    });

    return {
        vertex: vertexShader.toWGSL(),
        fragment: fragmentShader.toWGSL(),
    };
}
