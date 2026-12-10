import {
    GpuVertexPickContribution,
    GpuVertexPickPointStrategy,
    GpuVertexPickProvider,
    pickPointsByRay,
    registerGpuVertexPickProvider,
} from 'feng3d';
import { logic as getLogic } from '@feng3d/reactivity';
import type { ParticleSystem, ParticleSystemLogic } from './ParticleSystem';

/**
 * 粒子系统的 GPU 顶点拾取 provider（issue #59 阶段 1）。
 *
 * 粒子位置本身在 CPU 侧模拟，但**顶点**由顶点着色器按实例属性展开，`QuadGeometry`
 * 的包围盒与真实粒子团无关。这里把每个活跃粒子当作「中心 + 半径」的近似体，
 * 复用 `pickPointsByRay` 的两套策略：
 *
 * - `bounds`：整个粒子团的包围盒与射线求交（最便宜，可能命中粒子之间的空隙）；
 * - `nearest-center`（默认）：取沿射线最先到达、且中心到射线距离 ≤ 半径的粒子中心。
 *
 * 精度限制（公告牌四边形 vs 圆形近似、透明度不参与判定等）见
 * `docs/GPU_VERTEX_PICKING.md`。
 *
 * @param context provider 上下文
 */
export const particleSystemPickProvider: GpuVertexPickProvider = (context) =>
{
    const strategy: GpuVertexPickPointStrategy = context.options.particleStrategy ?? 'nearest-center';
    const method = strategy === 'bounds' ? 'bounds' : 'nearest-particle';
    const particleSystem = getLogic(context.component as ParticleSystem) as unknown as ParticleSystemLogic | null;

    if (!particleSystem)
    {
        return miss(method, 'no-transform');
    }

    const points = particleSystem.particlePickPoints;

    if (points.length === 0)
    {
        return miss(method, 'empty-particles', { particleStrategy: strategy });
    }

    const hit = pickPointsByRay(context.ray, points, strategy);

    if (!hit.hit)
    {
        return miss(method, 'miss', { particleStrategy: strategy });
    }

    return {
        hit: true,
        distance: hit.distance,
        point: hit.point,
        method,
        detail: {
            particleIndex: hit.index,
            particleStrategy: strategy,
        },
    };
};

/**
 * 构造一个粒子拾取的未命中贡献。
 *
 * @param method 尝试过的近似方法
 * @param reason 未命中原因
 * @param detail 附加诊断信息
 */
function miss(
    method: 'bounds' | 'nearest-particle',
    reason: 'no-transform' | 'empty-particles' | 'miss',
    detail: GpuVertexPickContribution['detail'] = {},
): GpuVertexPickContribution
{
    return {
        hit: false,
        distance: Infinity,
        point: null,
        method,
        detail: { ...detail, reason },
    };
}

// 上层扩展包登记自己的类型：feng3d 地基不 import 本包（R1 依赖方向）。
registerGpuVertexPickProvider('ParticleSystem', particleSystemPickProvider);
