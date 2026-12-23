import { analyzeDependencies, AnalyzedDependencies } from '../core/analyzeDependencies';
import { buildShader } from '../core/buildShader';
import { IStatement } from '../core/Statement';
import { setCurrentFunc } from '../core/currentFunc';
import { IElement, ShaderFuncCallMeta, ShaderValue } from '../core/IElement';
import { Float } from '../types/scalar/float';

/**
 * 条件类型：如果 T 是 Float，则添加 | number 支持
 */
type MaybeNumber<T> = T extends Float ? T | number : T;

/**
 * 参数信息
 */
interface ParamInfo
{
    name: string;
    glslType: string;
    wgslType: string;
    value: ShaderValue;
}

/**
 * func() 返回的可调用对象：调用时返回 ShaderValue，并携带其 ShaderFunc 定义。
 */
/** 取函数定义文本的能力（`func()` 的返回对象上都带） */
export interface FuncDefinitionSource
{
    /**
     * 生成该函数的 WGSL 定义（`fn name(...) -> T {...}`）。
     *
     * @returns 函数定义的 WGSL 文本
     */
    toWGSL(): string;
    /**
     * 生成该函数的 GLSL 定义。
     *
     * @param version 目标 GLSL 版本（1 = ES1.00，2 = ES3.00；缺省 2）
     * @returns 函数定义的 GLSL 文本
     */
    toGLSL(version?: 1 | 2): string;
}

export interface ShaderFuncCallable extends FuncDefinitionSource
{
    (...args: ShaderValue[]): ShaderValue;
    /** 关联的 ShaderFunc 实例（用于生成函数定义） */
    _shaderFunc: ShaderFunc<ShaderValue[], ShaderValue>;
    /**
     * 生成该函数的 WGSL 定义（`fn name(...) -> T {...}`）。
     *
     * 用于「把函数定义单独拼进手写着色器」的场景（如蒙皮模块）。
     *
     * @returns 函数定义的 WGSL 文本
     */
    toWGSL(): string;
    /**
     * 生成该函数的 GLSL 定义。
     *
     * @param version 目标 GLSL 版本（1 = ES1.00，2 = ES3.00；缺省 2）
     * @returns 函数定义的 GLSL 文本
     */
    toGLSL(version?: 1 | 2): string;
}

/**
 * Func 类
 */
export class Func
{
    readonly name: string;
    readonly body: () => void;
    statements: IStatement[] = [];
    dependencies: IElement[] = [];
    private _analyzedDependencies?: AnalyzedDependencies;

    constructor(name: string, body: () => void)
    {
        this.name = name;
        this.body = body;
    }

    /**
     * 执行函数体并收集语句和依赖（如果尚未收集）
     */
    protected executeBodyIfNeeded(): void
    {
        // 如果已经有依赖，说明已经执行过 body，不需要重复执行
        if (this.dependencies.length > 0 || this.statements.length > 0)
        {
            return;
        }

        // 设置当前函数，以便 _let 和 _return 可以收集语句和依赖
        setCurrentFunc(this);

        try
        {
            this.body();
        }
        finally
        {
            // 清除当前函数引用
            setCurrentFunc(null);
        }
    }

    /**
     * 获取分析后的依赖（只分析一次，后续使用缓存）
     */
    public getAnalyzedDependencies(): AnalyzedDependencies
    {
        if (!this._analyzedDependencies)
        {
            // 确保依赖已收集
            this.executeBodyIfNeeded();
            this._analyzedDependencies = analyzeDependencies(this.dependencies);
        }

        return this._analyzedDependencies;
    }

    /**
     * 转换为 GLSL 代码
     */
    toGLSL(): string
    {
        // 执行函数体收集语句和依赖（如果尚未收集）
        this.executeBodyIfNeeded();

        const lines: string[] = [];

        // 生成函数签名
        lines.push(`void ${this.name}() {`);

        this.statements.forEach((stmt) =>
        {
            const glsl = stmt.toGLSL();
            // 过滤掉空语句
            if (glsl.trim() !== '')
            {
                // 处理多行语句，为每行添加缩进
                const stmtLines = glsl.split('\n');
                for (const line of stmtLines)
                {
                    lines.push(`    ${line}`);
                }
            }
        });

        lines.push('}');

        return lines.join('\n');
    }

    /**
     * 转换为 WGSL 代码（基础实现，生成简单的函数体）
     * 子类（Vertex、Fragment）应覆盖此方法以处理各自特有的逻辑
     */
    toWGSL(): string
    {
        // 执行函数体收集语句和依赖（如果尚未收集）
        this.executeBodyIfNeeded();

        const lines: string[] = [];

        // 生成简单的函数签名（子类应覆盖以生成正确的签名）
        lines.push(`fn ${this.name}() {`);

        // 生成函数体语句
        this.statements.forEach((stmt) =>
        {
            const wgsl = stmt.toWGSL();
            // 处理多行语句，为每行添加缩进
            const stmtLines = wgsl.split('\n');
            for (const line of stmtLines)
            {
                lines.push(`    ${line}`);
            }
        });

        lines.push('}');

        return lines.join('\n');
    }

    /**
     * 生成 WGSL 函数体语句（供子类使用）
     * @returns 函数体语句数组，每行已添加缩进
     */
    protected generateWGSLStatements(): string[]
    {
        const lines: string[] = [];
        this.statements.forEach((stmt) =>
        {
            const wgsl = stmt.toWGSL();
            const stmtLines = wgsl.split('\n');
            for (const line of stmtLines)
            {
                lines.push(`    ${line}`);
            }
        });

        return lines;
    }

}

/**
 * 类型构造函数：无参调用返回一个 ShaderValue（如 vec3、float 等工厂函数）
 */
type TypeCtor<T extends ShaderValue = ShaderValue> = () => T;

/**
 * 参数定义类型：可以是类型构造函数，或 [名称, 类型构造函数] 元组
 */
type ParamDef = TypeCtor | [string, TypeCtor];

/**
 * ShaderFunc 类 - 表示一个可调用的着色器函数
 * 支持参数和返回值
 */
export class ShaderFunc<TParams extends ShaderValue[], TReturn extends ShaderValue>
{
    readonly name: string;
    readonly params: ParamInfo[];
    readonly returnType: { glslType: string; wgslType: string };
    readonly returnTypeFunc: TypeCtor<TReturn>;
    readonly statements: IStatement[] = [];
    readonly dependencies: IElement[] = [];

    private _glslCode1?: string;
    private _glslCode2?: string;
    private _wgslCode?: string;

    constructor(
        name: string,
        paramDefs: ParamDef[],
        returnTypeFunc: TypeCtor<TReturn>,
        body: (...params: TParams) => void,
    )
    {
        this.name = name;
        this.returnTypeFunc = returnTypeFunc;

        // 获取返回类型信息
        const returnSample = returnTypeFunc();
        this.returnType = {
            glslType: returnSample.glslType,
            wgslType: returnSample.wgslType,
        };

        // 从数组创建参数，支持两种格式：
        // 1. 类型构造函数：vec3 -> 参数名自动生成为 p0, p1, ...
        // 2. [名称, 类型构造函数]：['colorRGB', vec3] -> 使用指定的参数名
        this.params = paramDefs.map((def, index) =>
        {
            const isNamedParam = Array.isArray(def);
            const paramName = isNamedParam ? def[0] : `p${index}`;
            const typeFunc = isNamedParam ? def[1] : def;

            const sample = typeFunc();
            const paramValue = typeFunc();

            // 设置参数的 toGLSL 和 toWGSL 返回参数名
            paramValue.toGLSL = () => paramName;
            paramValue.toWGSL = () => paramName;

            return {
                name: paramName,
                glslType: sample.glslType,
                wgslType: sample.wgslType,
                value: paramValue,
            };
        });

        // 执行函数体收集语句
        const tempFunc = new Func(name, () =>
        {
            const paramValues = this.params.map((p) => p.value) as unknown as TParams;
            body(...paramValues);
        });

        // 执行收集
        setCurrentFunc(tempFunc);
        try
        {
            const paramValues = this.params.map((p) => p.value) as unknown as TParams;
            body(...paramValues);

            // 复制收集到的语句和依赖
            this.statements.push(...tempFunc.statements);
            this.dependencies.push(...tempFunc.dependencies);
        }
        finally
        {
            setCurrentFunc(null);
        }
    }

    /**
     * 调用此函数，返回一个表达式
     */
    call(...args: { [K in keyof TParams]: TParams[K] | number }): TReturn
    {
        const argExpressions = args.map((arg) =>
        {
            if (typeof arg === 'number')
            {
                // 格式化数字为浮点数（保持 .0 后缀）
                const numStr = Number.isInteger(arg) ? `${arg}.0` : arg.toString();

                return { toGLSL: () => numStr, toWGSL: () => numStr };
            }

            return arg as ShaderValue;
        });

        // 创建返回类型的实例，并设置其 toGLSL/toWGSL
        const result = this.returnTypeFunc() as TReturn;

        // 设置函数调用表达式
        result.toGLSL = () => `${this.name}(${argExpressions.map((a) => a.toGLSL()).join(', ')})`;
        result.toWGSL = () => `${this.name}(${argExpressions.map((a) => a.toWGSL()).join(', ')})`;
        result.dependencies = argExpressions as IElement[];

        // 标记需要此函数定义
        (result as TReturn & ShaderFuncCallMeta)._shaderFunc = this;

        return result;
    }

    /**
     * 生成 GLSL 函数定义
     *
     * @param version 目标 GLSL 版本（缺省 2）
     * @returns GLSL 函数定义文本
     */
    toGLSL(version: 1 | 2 = 2): string
    {
        const cached = version === 1 ? this._glslCode1 : this._glslCode2;
        if (cached) return cached;

        // 使用 buildShader 上下文来确保 return_ 等语句能正确生成
        // isHelperFunction: true 表示这是辅助函数，return_ 应该生成普通的 return 语句
        const code = buildShader({ language: 'glsl', stage: 'fragment', version, isHelperFunction: true }, () =>
        {
            const lines: string[] = [];

            // 生成函数签名（GLSL ES 1.00 允许 in 参数限定符）
            const paramStr = this.params.map((p) => `in ${p.glslType} ${p.name}`).join(', ');
            // void 返回类型：GLSL 里要写成前缀，void 时它就是 "void "；其它类型也走同一形式
            lines.push(`${this.returnType.glslType} ${this.name}(${paramStr}) {`);

            // 生成函数体
            for (const stmt of this.statements)
            {
                const code = stmt.toGLSL();
                if (code.trim())
                {
                    for (const line of code.split('\n'))
                    {
                        lines.push(`    ${line}`);
                    }
                }
            }

            lines.push('}');

            return lines.join('\n');
        });

        if (version === 1)
        {
            this._glslCode1 = code;
        }
        else
        {
            this._glslCode2 = code;
        }

        return code;
    }

    /**
     * 生成 WGSL 函数定义
     */
    toWGSL(): string
    {
        if (this._wgslCode) return this._wgslCode;

        // 使用 buildShader 上下文来确保 return_ 等语句能正确生成
        // isHelperFunction: true 表示这是辅助函数，return_ 应该生成普通的 return 语句
        this._wgslCode = buildShader({ language: 'wgsl', stage: 'fragment', version: 1, isHelperFunction: true }, () =>
        {
            const lines: string[] = [];

            // 生成函数签名
            const paramStr = this.params.map((p) => `${p.name}: ${p.wgslType}`).join(', ');
            // void 返回类型：WGSL 用 "-> T" 表示返回值，无返回值时**整个箭头省略**
            const returnSuffix = this.returnType.wgslType === 'void' ? '' : ` -> ${this.returnType.wgslType}`;
            lines.push(`fn ${this.name}(${paramStr})${returnSuffix} {`);

            // 生成函数体
            for (const stmt of this.statements)
            {
                const code = stmt.toWGSL();
                if (code.trim())
                {
                    for (const line of code.split('\n'))
                    {
                        lines.push(`    ${line}`);
                    }
                }
            }

            lines.push('}');

            return lines.join('\n');
        });

        return this._wgslCode;
    }
}

// 类型辅助：从类型构造函数数组推导参数类型（支持两种格式）
type ParamTypesFromDefs<T extends ParamDef[]> = {
    [K in keyof T]: T[K] extends [string, TypeCtor<infer R>]
        ? R
        : T[K] extends TypeCtor<infer R>
            ? R
            : never;
};

// 类型辅助：为调用参数添加 | number 支持（仅用于函数调用签名）
type CallParamsFromDefs<T extends ParamDef[]> = {
    [K in keyof T]: T[K] extends [string, TypeCtor<infer R>]
        ? MaybeNumber<R>
        : T[K] extends TypeCtor<infer R>
            ? MaybeNumber<R>
            : never;
};

// 辅助类型：判断是否所有参数都是带名称的格式（未使用，保留以备将来扩展）
// type AllNamed<T extends ParamDef[]> = T extends [string, TypeCtor][] ? true : false;

/**
 * 定义着色器函数
 * @param name 函数名
 * @param paramDefs 参数定义数组，支持两种格式：
 *   - 类型构造函数：[vec3, float] -> 参数名自动生成为 p0, p1, ...
 *   - 带名称的元组：[['colorRGB', vec3], ['gammaCorrection', float]] -> 使用指定的参数名
 * @param returnType 返回类型，如 vec3
 * @param body 函数体，接收参数并返回结果（使用 return_ 表达返回值）
 * @returns 可调用的着色器函数
 *
 * @example
 * ```typescript
 * // 使用自动参数名
 * const rgbToSrgb = func('rgbToSrgb', [vec3, float], vec3, (colorRGB, gammaCorrection) => {
 *     // ...
 * });
 *
 * // 使用指定参数名（与 GLSL 一致）
 * const rgbToSrgb = func('rgbToSrgb', [['colorRGB', vec3], ['gammaCorrection', float]], vec3, (colorRGB, gammaCorrection) => {
 *     // ...
 * });
 *
 * // 调用
 * const result = rgbToSrgb(someColor, 0.41666);
 * ```
 */
// 重载：带名称的参数定义（2个参数）
export function func<
    N1 extends string, T1 extends TypeCtor,
    N2 extends string, T2 extends TypeCtor,
    TReturn extends ShaderValue,
>(
    name: string,
    paramDefs: [[N1, T1], [N2, T2]],
    returnType: TypeCtor<TReturn>,
    body: (p1: ReturnType<T1>, p2: ReturnType<T2>) => void,
): ((p1: ReturnType<T1>, p2: ReturnType<T2>) => TReturn) & FuncDefinitionSource;

// 重载：带名称的参数定义（3个参数）
export function func<
    N1 extends string, T1 extends TypeCtor,
    N2 extends string, T2 extends TypeCtor,
    N3 extends string, T3 extends TypeCtor,
    TReturn extends ShaderValue,
>(
    name: string,
    paramDefs: [[N1, T1], [N2, T2], [N3, T3]],
    returnType: TypeCtor<TReturn>,
    body: (p1: ReturnType<T1>, p2: ReturnType<T2>, p3: ReturnType<T3>) => void,
): ((p1: ReturnType<T1>, p2: ReturnType<T2>, p3: ReturnType<T3>) => TReturn) & FuncDefinitionSource;

// 重载：带名称的参数定义（4个参数）
export function func<
    N1 extends string, T1 extends TypeCtor,
    N2 extends string, T2 extends TypeCtor,
    N3 extends string, T3 extends TypeCtor,
    N4 extends string, T4 extends TypeCtor,
    TReturn extends ShaderValue,
>(
    name: string,
    paramDefs: [[N1, T1], [N2, T2], [N3, T3], [N4, T4]],
    returnType: TypeCtor<TReturn>,
    body: (p1: ReturnType<T1>, p2: ReturnType<T2>, p3: ReturnType<T3>, p4: ReturnType<T4>) => void,
): ((p1: ReturnType<T1>, p2: ReturnType<T2>, p3: ReturnType<T3>, p4: ReturnType<T4>) => TReturn) & FuncDefinitionSource;

// 重载：不带名称的参数定义（通用）
export function func<
    TParamDefs extends ParamDef[],
    TReturn extends ShaderValue,
>(
    name: string,
    paramDefs: [...TParamDefs],
    returnType: TypeCtor<TReturn>,
    body: (...params: ParamTypesFromDefs<TParamDefs>) => void,
): ((...args: CallParamsFromDefs<TParamDefs>) => TReturn) & FuncDefinitionSource;

// 实现
export function func(
    name: string,
    paramDefs: ParamDef[],
    returnType: TypeCtor,
    body: (...params: ShaderValue[]) => void,
): ShaderFuncCallable
{
    const shaderFunc = new ShaderFunc(
        name,
        paramDefs,
        returnType,
        body,
    );

    // 返回一个可调用的函数
    const callable = ((...args: ShaderValue[]) => shaderFunc.call(...args)) as ShaderFuncCallable;

    // 附加 ShaderFunc 实例以便获取函数定义
    callable._shaderFunc = shaderFunc;
    callable.toWGSL = () => shaderFunc.toWGSL();
    callable.toGLSL = (version?: 1 | 2) => shaderFunc.toGLSL(version);

    return callable;
}
