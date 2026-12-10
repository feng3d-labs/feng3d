/**
 * `bezierCurve*` 历史命名的**别名兼容层**（issue #603 批 C）。
 *
 * ## 为什么这个文件还在
 *
 * 批 B（§11.19）把 `class BezierCurve` 纯函数化到本文件，与 `src/bezier/Bezier.ts` 的
 * `class Bezier` 构成**逐方法重复的两份实现**。批 C 把两份实现合并到唯一一份
 * `src/bezier/bezier.ts`，函数名统一为 `bezierXxx`。
 *
 * 本文件因此只剩「旧名字 → 新函数」的再导出：**没有任何算法**，删掉它不会丢失行为。
 * 保留它是为了让「`bezierCurve*` 的既有导入」与「`@feng3d/math` 包入口的导出面」不破坏；
 * 新代码请直接用 `bezier/bezier.ts` 的 `bezier*` 函数（`animationCurve.ts` 已迁过去）。
 *
 * ## 行为差异（只有一处，见方案 §11.20.2）
 *
 * `bezierCurveMerge` 收到非 0 / 1 的 `mergeType` 时，旧实现是 `console.error` 后静默继续
 * （产出含 `undefined` 的数组）；合并后统一走 `bezierMerge` 的**显式抛错**。
 * 正常路径（`mergeType = 0 / 1`）逐位不变。
 */
export {
    bezierLinear as bezierCurveLinear,
    bezierLinearDerivative as bezierCurveLinearDerivative,
    bezierLinearSecondDerivative as bezierCurveLinearSecondDerivative,
    bezierQuadratic as bezierCurveQuadratic,
    bezierQuadraticDerivative as bezierCurveQuadraticDerivative,
    bezierQuadraticSecondDerivative as bezierCurveQuadraticSecondDerivative,
    bezierCubic as bezierCurveCubic,
    bezierCubicDerivative as bezierCurveCubicDerivative,
    bezierCubicSecondDerivative as bezierCurveCubicSecondDerivative,
    bezierBn as bezierCurveBn,
    bezierBnDerivative as bezierCurveBnDerivative,
    bezierBnSecondDerivative as bezierCurveBnSecondDerivative,
    bezierBnND as bezierCurveBnND,
    bezierGetValue as bezierCurveGetValue,
    bezierGetDerivative as bezierCurveGetDerivative,
    bezierGetSecondDerivative as bezierCurveGetSecondDerivative,
    bezierGetExtremums as bezierCurveGetExtremums,
    bezierGetMonotoneIntervals as bezierCurveGetMonotoneIntervals,
    bezierGetTFromValue as bezierCurveGetTFromValue,
    bezierSplit as bezierCurveSplit,
    bezierMerge as bezierCurveMerge,
    bezierGetSamples as bezierCurveGetSamples,
} from '../bezier/bezier';
