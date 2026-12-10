import { equationSolvingLine } from './equationSolving';

/**
 * Bézier 曲线的**唯一一份**纯函数实现（issue #603 批 C）。
 *
 * ## 来历：两份逐方法重复的实现合并成一份
 *
 * 本文件原先有两个来源：
 *
 * 1. `src/bezier/Bezier.ts` 的 `export class Bezier` + 模块级单例 `export const bezier = new Bezier()`；
 * 2. `src/curve/BezierCurve.ts` 的 `export class BezierCurve` + 模块级单例 `export const bezierCurve`，
 *    后者已在批 B（issue #603，见方案 §11.19）先行纯函数化为 `src/curve/bezierCurve.ts`。
 *
 * 批次 C 把两者合并为本文件：`bezierCurveXxx` 更名为 `bezierXxx`（去掉中间词），
 * 函数体逐行来自 `curve/bezierCurve.ts`（其注释与实现均已按纯函数形态维护过），
 * 因此**不再存在两份实现**。`src/curve/bezierCurve.ts` 保留为历史命名的**别名兼容层**。
 *
 * ## 两条旧 API 的行为都保留（分歧点决策见方案 §11.20.2）
 *
 * - 函数层 `bezierGetSamples` 返回 `{ t, v }[]`（原 `BezierCurve` 形态，信息更全）；
 * - 兼容对象 `bezier.getSamples` 返回 `number[]`（原 `Bezier` 形态，由本文件内一层 `map` 适配）；
 * - `merge` 收到非 0 / 1 的 `mergeType` 时**抛错**（原 `Bezier.merge` 的形态；
 *   原 `bezierCurveMerge` 的 `console.error` 是静默继续的缺陷，本批统一为显式失败）。
 *
 * ## 兼容层
 *
 * - `bezier`：原模块级单例的替代品，纯函数命名空间对象（不是 class、不是 `new` 出来的实例）；
 * - `Bezier`：原 class 名的**类型别名**（`typeof bezier`），`import type { Bezier }` 仍可用，
 *   `new Bezier()` 不再可用（去 class 化的既定取舍，见 issue #603 验收判据 3）。
 *
 * @see https://en.wikipedia.org/wiki/B%C3%A9zier_curve
 */

/**
 * 线性Bézier曲线
 * 给定不同的点P0和P1，线性Bézier曲线就是这两个点之间的直线。曲线由下式给出
 * ```
 * B(t) = p0 + t * (p1 - p0) = (1 - t) * p0 + t * p1 , 0 <= t && t <= 1
 * ```
 * 相当于线性插值
 *
 * @param t 插值度
 * @param p0 点0
 * @param p1 点1
 */
export function bezierLinear(t: number, p0: number, p1: number)
{
    return p0 + t * (p1 - p0);
    // return (1 - t) * p0 + t * p1;
}

/**
 * 线性Bézier曲线关于t的导数
 * @param t 插值度
 * @param p0 点0
 * @param p1 点1
 */
export function bezierLinearDerivative(t: number, p0: number, p1: number)
{
    return p1 - p0;
}

/**
 * 线性Bézier曲线关于t的二阶导数
 * @param _t 插值度
 * @param _p0 点0
 * @param _p1 点1
 */
export function bezierLinearSecondDerivative(_t: number, _p0: number, _p1: number)
{
    return 0;
}

/**
 * 二次Bézier曲线
 *
 * 二次Bézier曲线是由函数B（t）跟踪的路径，给定点P0，P1和P2，
 * ```
 * B(t) = (1 - t) * ((1 - t) * p0 + t * p1) + t * ((1 - t) * p1 + t * p2) , 0 <= t && t <= 1
 * ```
 * 这可以解释为分别从P0到P1和从P1到P2的线性Bézier曲线上相应点的线性插值。重新排列前面的等式得出：
 * ```
 * B(t) = (1 - t) * (1 - t) * p0 + 2 * (1 - t) * t * p1 + t * t * p2 , 0 <= t && t <= 1
 * ```
 * Bézier曲线关于t的导数是
 * ```
 * B'(t) = 2 * (1 - t) * (p1 - p0) + 2 * t * (p2 - p1)
 * ```
 * 从中可以得出结论：在P0和P2处曲线的切线在P 1处相交。随着t从0增加到1，曲线沿P1的方向从P0偏离，然后从P1的方向弯曲到P2。
 *
 * Bézier曲线关于t的二阶导数是
 * ```
 * B''(t) = 2 * (p2 - 2 * p1 + p0)
 * ```
 *
 * @param t 插值度
 * @param p0 点0
 * @param p1 点1
 * @param p2 点2
 */
export function bezierQuadratic(t: number, p0: number, p1: number, p2: number)
{
    // return bezierLinear(t, bezierLinear(t, p0, p1), bezierLinear(t, p1, p2));
    // return (1 - t) * ((1 - t) * p0 + t * p1) + t * ((1 - t) * p1 + t * p2);
    return (1 - t) * (1 - t) * p0 + 2 * (1 - t) * t * p1 + t * t * p2;
}

/**
 * 二次Bézier曲线关于t的导数
 * @param t 插值度
 * @param p0 点0
 * @param p1 点1
 * @param p2 点2
 */
export function bezierQuadraticDerivative(t: number, p0: number, p1: number, p2: number)
{
    // return 2 * bezierLinear(t, bezierLinearDerivative(t, p0, p1), bezierLinearDerivative(t, p1, p2));
    return 2 * (1 - t) * (p1 - p0) + 2 * t * (p2 - p1);
}

/**
 * 二次Bézier曲线关于t的二阶导数
 * @param t 插值度
 * @param p0 点0
 * @param p1 点1
 * @param p2 点2
 */
export function bezierQuadraticSecondDerivative(t: number, p0: number, p1: number, p2: number)
{
    // return 1 * 2 * bezierLinearDerivative(t, p1 - p0, p2 - p1)
    // return 1 * 2 * ((p2 - p1) - (p1 - p0));
    return 2 * (p2 - 2 * p1 + p0);
}

/**
 * 立方Bézier曲线
 *
 * 平面中或高维空间中（其实一维也是成立的，这里就是使用一维计算）的四个点P0，P1，P2和P3定义了三次Bézier曲线。
 * 曲线开始于P0朝向P1并且从P2的方向到达P3。通常不会通过P1或P2; 这些点只是为了提供方向信息。
 * P1和P2之间的距离在转向P2之前确定曲线向P1移动的“多远”和“多快” 。
 *
 * 对于由点Pi，Pj和Pk定义的二次Bézier曲线，可以将Bpipjpk(t)写成三次Bézier曲线，它可以定义为两条二次Bézier曲线的仿射组合：
 * ```
 * B(t) = (1 - t) * Bp0p1p2(t) + t * Bp1p2p3(t) , 0 <= t && t <= 1
 * ```
 * 曲线的显式形式是：
 * ```
 * B(t) = (1 - t) * (1 - t) * (1 - t) * p0 + 3 * (1 - t) * (1 - t) * t * p1 + 3 * (1 - t) * t * t * p2 + t * t * t * p3 , 0 <= t && t <= 1
 * ```
 * 对于P1和P2的一些选择，曲线可以相交，或者包含尖点。
 *
 * 三次Bézier曲线相对于t的导数是
 * ```
 * B'(t) = 3 * (1 - t) * (1 - t) * (p1 - p0) + 6 * (1 - t) * t * (p2 - p1) + 3 * t * t * (p3 - p2);
 * ```
 * 三次Bézier曲线关于t的二阶导数是
 * ```
 * 6 * (1 - t) * (p2 - 2 * p1 + p0) + 6 * t * (p3 - 2 * p2 + p1);
 * ```
 *
 * @param t 插值度
 * @param p0 点0
 * @param p1 点1
 * @param p2 点2
 * @param p3 点3
 */
export function bezierCubic(t: number, p0: number, p1: number, p2: number, p3: number)
{
    // return bezierLinear(t, bezierQuadratic(t, p0, p1, p2), bezierQuadratic(t, p1, p2, p3));
    return (1 - t) * (1 - t) * (1 - t) * p0 + 3 * (1 - t) * (1 - t) * t * p1 + 3 * (1 - t) * t * t * p2 + t * t * t * p3;
}

/**
 * 三次Bézier曲线关于t的导数
 * @param t 插值度
 * @param p0 点0
 * @param p1 点1
 * @param p2 点2
 * @param p3 点3
 */
export function bezierCubicDerivative(t: number, p0: number, p1: number, p2: number, p3: number)
{
    // return 3 * bezierLinear(t, bezierQuadraticDerivative(t, p0, p1, p2), bezierQuadraticDerivative(t, p1, p2, p3));
    return 3 * (1 - t) * (1 - t) * (p1 - p0) + 6 * (1 - t) * t * (p2 - p1) + 3 * t * t * (p3 - p2);
}

/**
 * 三次Bézier曲线关于t的二阶导数
 * @param t 插值度
 * @param p0 点0
 * @param p1 点1
 * @param p2 点2
 */
export function bezierCubicSecondDerivative(t: number, p0: number, p1: number, p2: number, p3: number)
{
    // return 3 * bezierLinear(t, bezierQuadraticSecondDerivative(t, p0, p1, p2), bezierQuadraticSecondDerivative(t, p1, p2, p3));
    return 6 * (1 - t) * (p2 - 2 * p1 + p0) + 6 * t * (p3 - 2 * p2 + p1);
}

/**
 * n次Bézier曲线
 *
 * 一般定义
 *
 * Bézier曲线可以定义为任意度n。
 *
 * @param t 插值度
 * @param ps 点列表 ps.length === n+1
 * @param processs 收集中间过程数据，可用作Bézier曲线动画数据
 */
export function bezierBn(t: number, ps: number[], processs?: number[][])
{
    ps = ps.concat();
    if (processs)
    { processs.push(ps.concat()); }
    // n次Bézier递推
    for (let i = ps.length - 1; i > 0; i--)
    {
        for (let j = 0; j < i; j++)
        {
            ps[j] = (1 - t) * ps[j] + t * ps[j + 1];
        }
        if (processs)
        {
            ps.length = ps.length - 1;
            processs.push(ps.concat());
        }
    }

    return ps[0];
}

/**
 * n次Bézier曲线关于t的导数
 *
 * 一般定义
 *
 * Bézier曲线可以定义为任意度n。
 *
 * @param t 插值度
 * @param ps 点列表 ps.length === n+1
 */
export function bezierBnDerivative(t: number, ps: number[])
{
    if (ps.length < 2)
    { return 0; }
    ps = ps.concat();
    // 进行
    for (let i = 0, n = ps.length - 1; i < n; i++)
    {
        ps[i] = ps[i + 1] - ps[i];
    }
    //
    ps.length = ps.length - 1;
    const v = ps.length * bezierBn(t, ps);

    return v;
}

/**
 * n次Bézier曲线关于t的二阶导数
 *
 * 一般定义
 *
 * Bézier曲线可以定义为任意度n。
 *
 * @param t 插值度
 * @param ps 点列表 ps.length === n+1
 */
export function bezierBnSecondDerivative(t: number, ps: number[])
{
    if (ps.length < 3)
    { return 0; }
    ps = ps.concat();
    // 进行
    for (let i = 0, n = ps.length - 1; i < n; i++)
    {
        ps[i] = ps[i + 1] - ps[i];
    }
    //
    ps.length = ps.length - 1;
    const v = ps.length * bezierBnDerivative(t, ps);

    return v;
}

/**
 * n次Bézier曲线关于t的dn阶导数
 *
 * Bézier曲线可以定义为任意度n。
 *
 * @param t 插值度
 * @param dn 求导次数
 * @param ps 点列表     ps.length === n+1
 */
export function bezierBnND(t: number, dn: number, ps: number[])
{
    if (ps.length < dn + 1)
    { return 0; }
    let factorial = 1;

    ps = ps.concat();
    for (let j = 0; j < dn; j++)
    {
        // 进行
        for (let i = 0, n = ps.length - 1; i < n; i++)
        {
            ps[i] = ps[i + 1] - ps[i];
        }
        //
        ps.length = ps.length - 1;
        factorial *= ps.length;
    }
    const v = factorial * bezierBn(t, ps);

    return v;
}

/**
 * 获取曲线在指定插值度上的值
 * @param t 插值度
 * @param ps 点列表
 */
export function bezierGetValue(t: number, ps: number[]): number
{
    if (ps.length === 2)
    {
        return bezierLinear(t, ps[0], ps[1]);
    }
    if (ps.length === 3)
    {
        return bezierQuadratic(t, ps[0], ps[1], ps[2]);
    }
    if (ps.length === 4)
    {
        return bezierCubic(t, ps[0], ps[1], ps[2], ps[3]);
    }

    return bezierBn(t, ps);
    // var t1 = 1 - t;
    // return t1 * t1 * t1 * ps[0] + 3 * t1 * t1 * t * ps[1] + 3 * t1 * t * t * ps[2] + t * t * t * ps[3];
}

/**
 * 获取曲线在指定插值度上的导数(斜率)
 * @param t 插值度
 * @param ps 点列表
 */
export function bezierGetDerivative(t: number, ps: number[]): number
{
    if (ps.length === 2)
    {
        return bezierLinearDerivative(t, ps[0], ps[1]);
    }
    if (ps.length === 3)
    {
        return bezierQuadraticDerivative(t, ps[0], ps[1], ps[2]);
    }
    if (ps.length === 4)
    {
        return bezierCubicDerivative(t, ps[0], ps[1], ps[2], ps[3]);
    }

    return bezierBnDerivative(t, ps);
    // return 3 * (1 - t) * (1 - t) * (ps[1] - ps[0]) + 6 * (1 - t) * t * (ps[2] - ps[1]) + 3 * t * t * (ps[3] - ps[2]);
}

/**
 * 获取曲线在指定插值度上的二阶导数
 * @param t 插值度
 * @param ps 点列表
 */
export function bezierGetSecondDerivative(t: number, ps: number[]): number
{
    if (ps.length === 2)
    {
        return bezierLinearSecondDerivative(t, ps[0], ps[1]);
    }
    if (ps.length === 3)
    {
        return bezierQuadraticSecondDerivative(t, ps[0], ps[1], ps[2]);
    }
    if (ps.length === 4)
    {
        return bezierCubicSecondDerivative(t, ps[0], ps[1], ps[2], ps[3]);
    }

    return bezierBnSecondDerivative(t, ps);
    // return 3 * (1 - t) * (1 - t) * (ps[1] - ps[0]) + 6 * (1 - t) * t * (ps[2] - ps[1]) + 3 * t * t * (ps[3] - ps[2]);
}

/**
 * 查找区间内极值列表
 *
 * @param ps 点列表
 * @param numSamples 采样次数，用于分段查找极值
 * @param precision 查找精度
 *
 * @returns 极值列表 {} {ts: 极值插值度列表,vs: 极值值列表}
 */
export function bezierGetExtremums(ps: number[], numSamples = 10, precision = 0.0000001)
{
    const samples: number[] = [];

    for (let i = 0; i <= numSamples; i++)
    {
        samples.push(bezierGetDerivative(i / numSamples, ps));
    }
    // 查找存在解的分段
    //
    const resultTs: number[] = [];
    const resultVs: number[] = [];

    for (let i = 0, n = numSamples; i < n; i++)
    {
        if (samples[i] * samples[i + 1] < 0)
        {
            // samples 两端异号说明该分段内必有解，equationSolvingLine 不会返回 undefined；?? Number.NaN 仅是类型兜底
            const guessT = equationSolvingLine((x) => bezierGetDerivative(x, ps), i / numSamples, (i + 1) / numSamples, precision) ?? Number.NaN;

            resultTs.push(guessT);
            resultVs.push(bezierGetValue(guessT, ps));
        }
    }

    return { ts: resultTs, vs: resultVs };
}

/**
 * 获取单调区间列表
 *
 * @param ps
 * @param numSamples
 * @param precision
 * @returns ts: 区间结点插值度列表,vs: 区间结点值列表
 */
export function bezierGetMonotoneIntervals(ps: number[], numSamples = 10, precision = 0.0000001)
{
    // 区间内的单调区间
    const monotoneIntervalTs = [0, 1];
    const monotoneIntervalVs = [ps[0], ps[ps.length - 1]];
    // 预先计算好极值
    const extremums = bezierGetExtremums(ps, numSamples, precision);

    for (let i = 0; i < extremums.ts.length; i++)
    {
        // 增加单调区间
        monotoneIntervalTs.splice(i + 1, 0, extremums.ts[i]);
        monotoneIntervalVs.splice(i + 1, 0, extremums.vs[i]);
    }

    return { ts: monotoneIntervalTs, vs: monotoneIntervalVs };
}

/**
 * 获取目标值所在的插值度T
 *
 * @param targetV 目标值
 * @param ps 点列表
 * @param numSamples 分段数量，用于分段查找，用于解决寻找多个解、是否无解等问题；过少的分段可能会造成找不到存在的解决，过多的分段将会造成性能很差。
 * @param precision 查找精度
 *
 * @returns 返回解数组
 */
export function bezierGetTFromValue(targetV: number, ps: number[], numSamples = 10, precision = 0.0000001)
{
    // 获取单调区间
    const monotoneIntervals = bezierGetMonotoneIntervals(ps, numSamples, precision);
    const monotoneIntervalTs = monotoneIntervals.ts;
    const monotoneIntervalVs = monotoneIntervals.vs;

    // 存在解的单调区间
    const results: number[] = [];
    // 遍历单调区间

    for (let i = 0, n = monotoneIntervalVs.length - 1; i < n; i++)
    {
        if ((monotoneIntervalVs[i] - targetV) * (monotoneIntervalVs[i + 1] - targetV) <= 0)
        {
            const fx = (x) => bezierGetValue(x, ps) - targetV;

            // 连线法
            const result = equationSolvingLine(fx, monotoneIntervalTs[i], monotoneIntervalTs[i + 1], precision);

            // 区间两端函数值异号，方程必有解，equationSolvingLine 不会返回 undefined
            results.push(result ?? Number.NaN);
        }
    }

    return results;
}

/**
 * 分割曲线
 *
 * 在曲线插值度t位置分割为两条连接起来与原曲线完全重合的曲线
 *
 * @param t 分割位置（插值度）
 * @param ps 被分割曲线点列表
 * @returns 返回两条曲线组成的数组
 */
export function bezierSplit(t: number, ps: number[])
{
    // 获取曲线的动画过程
    const processs: number[][] = [];

    bezierBn(t, ps, processs);

    // 第一条曲线
    const fps: number[] = [];
    // 第二条曲线
    const sps: number[] = [];
    // 使用当前t值进行分割曲线

    for (let i = processs.length - 1; i >= 0; i--)
    {
        if (i === processs.length - 1)
        {
            // 添加关键点
            fps.push(processs[i][0]);
            fps.push(processs[i][0]);
        }
        else
        {
            // 添加左右控制点
            fps.unshift(processs[i][0]);
            // 非最后一个元素在上一轮已被 length-1 缩短，长度至少为 2，pop 必有值
            sps.push(processs[i].pop()!);
        }
    }

    return [fps, sps];
}

/**
 * 合并曲线
 *
 * 合并两条连接的曲线为一条曲线并且可以还原为分割前的曲线
 *
 * @param fps 第一条曲线点列表
 * @param sps 第二条曲线点列表
 * @param mergeType 合并方式。mergeType = 0时进行还原合并，还原拆分之前的曲线；mergeType = 1时进行拟合合并，合并后的曲线会经过两条曲线的连接点；
 */
export function bezierMerge(fps: number[], sps: number[], mergeType = 0)
{
    fps = fps.concat();
    sps = sps.concat();
    const processs: number[][] = [];
    // 原实现此处 t 未赋值，参与算术会得到 NaN；显式初始化为 NaN 以保持运行时行为不变
    let t: number = Number.NaN;
    // 上条曲线
    let pps: number[];
    // 当前曲线
    let ps: number[];

    for (let i = 0, n = fps.length; i < n; i++)
    {
        ps = processs[i] = [];
        if (i === 0)
        {
            // 循环轮数等于进入循环时的 fps.length，每轮 pop 必有值
            processs[i][0] = fps.pop()!;
            sps.shift();
        }
        else if (i === 1)
        {
            // 计算t值
            // 循环轮数等于进入循环时的 fps.length，每轮 pop 必有值
            processs[i][0] = fps.pop()!;
            // 与 fps.pop 成对调用，sps 由调用方按同长度传入；! 不改变运行时取值
            processs[i][1] = sps.shift()!;
            t = (processs[i - 1][0] - processs[i][0]) / (processs[i][1] - processs[i][0]);
        }
        else
        {
            pps = processs[i - 1];
            // 前面增加点；循环轮数等于进入循环时的 fps.length，每轮 pop 必有值
            const nfp = fps.pop()!;
            // 后面增加点；与 fps.pop 成对调用，sps 由调用方按同长度传入；! 不改变运行时取值
            const nsp = sps.shift()!;
            // 从前往后计算
            const ps0: number[] = [];

            ps0[0] = nfp;
            for (let j = 0, n = pps.length; j < n; j++)
            {
                ps0[j + 1] = ps0[j] + (pps[j] - ps0[j]) / t;
            }
            // 从后往前计算
            const ps1: number[] = [];

            ps1[pps.length] = nsp;
            for (let j = pps.length - 1; j >= 0; j--)
            {
                ps1[j] = ps1[j + 1] - (ps1[j + 1] - pps[j]) / (1 - t);
            }
            // 拟合合并,合并前后两个方向的计算
            if (mergeType === 1)
            {
                for (let j = 0, n = ps0.length - 1; j <= n; j++)
                {
                    ps[j] = (ps0[j] * (n - j) + ps1[j] * j) / n;
                }
            }
            else if (mergeType === 0)
            {
                // 还原合并，前半段使用从前往后计算，后半段使用从后往前计算
                for (let j = 0, n = ps0.length - 1; j <= n; j++)
                {
                    if (j < n / 2)
                    {
                        ps[j] = ps0[j];
                    }
                    else if (j > n / 2)
                    {
                        ps[j] = ps1[j];
                    }
                    else
                    {
                        ps[j] = (ps0[j] + ps1[j]) / 2;
                    }
                }
            }
            else
            {
                // 与旧 `Bezier.merge` 一致：非法 mergeType 显式失败，不静默产出含 undefined 的数组
                throw `合并类型 mergeType ${mergeType} 错误!`;
            }
        }
    }

    return processs.pop();
}

/**
 * 获取曲线样本数据
 *
 * 这些点可用于连线来拟合曲线。
 *
 * @param ps 点列表
 * @param num 采样次数 ，采样点分别为[0,1/num,2/num,....,(num-1)/num,1]
 */
export function bezierGetSamples(ps: number[], num = 100)
{
    const results: { t: number, v: number }[] = [];

    for (let i = 0; i <= num; i++)
    {
        const t = i / num;
        const p = bezierGetValue(t, ps);

        results.push({ t, v: p });
    }

    return results;
}

/**
 * 旧 `export const bezier = new Bezier()` 的替代品：**纯函数命名空间对象**。
 *
 * 旧 class 的 22 个方法名与签名保持不变，`bezier.linear(...)` / `bezier.getValue(...)`
 * 这类既有调用点无需改动；只有「构造新实例」不再可能——Bézier 计算本就无状态，不需要实例。
 *
 * 唯一有形态差异的是 `getSamples`：旧 `Bezier.getSamples` 返回 `number[]`，这里保持该形态
 * （函数层 `bezierGetSamples` 返回 `{ t, v }[]`，两者共用同一份采样实现）。
 */
export const bezier = {
    linear: bezierLinear,
    linearDerivative: bezierLinearDerivative,
    linearSecondDerivative: bezierLinearSecondDerivative,
    quadratic: bezierQuadratic,
    quadraticDerivative: bezierQuadraticDerivative,
    quadraticSecondDerivative: bezierQuadraticSecondDerivative,
    cubic: bezierCubic,
    cubicDerivative: bezierCubicDerivative,
    cubicSecondDerivative: bezierCubicSecondDerivative,
    bn: bezierBn,
    bnDerivative: bezierBnDerivative,
    bnSecondDerivative: bezierBnSecondDerivative,
    bnND: bezierBnND,
    getValue: bezierGetValue,
    getDerivative: bezierGetDerivative,
    getSecondDerivative: bezierGetSecondDerivative,
    getExtremums: bezierGetExtremums,
    getMonotoneIntervals: bezierGetMonotoneIntervals,
    getTFromValue: bezierGetTFromValue,
    split: bezierSplit,
    merge: bezierMerge,

    /**
     * 获取曲线样本数据（旧 `Bezier.getSamples` 的 `number[]` 形态）。
     *
     * @param ps 点列表
     * @param num 采样次数，采样点分别为 [0, 1/num, 2/num, ..., (num-1)/num, 1]
     */
    getSamples(ps: number[], num = 100): number[]
    {
        return bezierGetSamples(ps, num).map((sample) => sample.v);
    },
};

/**
 * 旧 `Bezier` class 名的类型别名（对象形态 `typeof bezier`）。
 *
 * `import type { Bezier } from '@feng3d/math'` 的消费方无需改动；
 * `new Bezier()` 不再可用——class 已删除（issue #603 去 class 化的既定取舍）。
 */
export type Bezier = typeof bezier;
