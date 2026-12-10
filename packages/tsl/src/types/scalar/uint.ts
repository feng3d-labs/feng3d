import { IElement, ShaderValue } from '../../core/IElement';
import { isVariableHost, bindToVariableHost } from '../../core/variableHost';
import { formatOperand } from '../../core/expressionUtils';
import { Bool } from './bool';

/**
 * UInt 类，用于表示无符号整数类型（uint/u32）
 * @internal 库外部不应直接使用 `new UInt()`，应使用 `uint()` 函数
 */
export class UInt implements ShaderValue
{
    readonly glslType = 'uint';
    readonly wgslType = 'u32';

    toGLSL!: () => string;
    toWGSL!: () => string;
    dependencies!: IElement[];

    /**
     * 获取原始 WGSL 表达式（不带类型转换）
     * 用于数组索引等场景，避免不必要的 u32() 转换
     */
    toRawWGSL?: () => string;

    /**
     * 标记此 UInt 是否来自 GLSL 中实际为 int 类型的 builtin（如 gl_VertexID、gl_InstanceID）
     * 用于在生成 GLSL 代码时避免使用 `u` 后缀
     */
    private _isGLSLInt = false;

    constructor();
    constructor(value: number);
    constructor(other: IElement);
    constructor(...args: (number | IElement)[])
    {
        if (args.length === 0)
        {
            // 无参数构造函数，用于 var_ 函数创建新实例
            return;
        }
        if (args.length === 1 && typeof args[0] === 'number')
        {
            const value = args[0] as number;
            const uintValue = Math.floor(value); // 确保是整数
            this.toGLSL = () => `${uintValue}u`;
            this.toWGSL = () => `${uintValue}u`;
            this.dependencies = [];
        }
        else if (args.length === 1 && isVariableHost(args[0]))
        {
            // 从变量宿主（Uniform/Attribute/Varying）构造：将此实例作为宿主的类型值
            bindToVariableHost(this, args[0]);
        }
        else if (args.length === 1 && typeof args[0] === 'object')
        {
            const other = args[0] as IElement;
            this.dependencies = [other];

            // 类型转换，将其他类型转换为uint
            this.toGLSL = () => `uint(${other.toGLSL()})`;
            this.toWGSL = () => `u32(${other.toWGSL()})`;
        }
        else
        {
            throw new Error('Invalid arguments for UInt');
        }
    }

    divide(other: UInt | number): UInt
    {
        const result = new UInt();
        // 支持另一个 u32 变量（如 `i / w`），不只是字面量
        if (typeof other !== 'number')
        {
            result.toGLSL = () => `${this.toGLSL()} / ${other.toGLSL()}`;
            result.toWGSL = () => `${this.toWGSL()} / ${other.toWGSL()}`;
            result.dependencies = [this, other];

            return result;
        }
        const intValue = Math.floor(other);
        // 如果来自 GLSL int 类型的 builtin，不使用 u 后缀
        result.toGLSL = () => `${this.toGLSL()} / ${intValue}${this._isGLSLInt ? '' : 'u'}`;
        result.toWGSL = () => `${this.toWGSL()} / ${intValue}u`;
        result.dependencies = [this];
        result._isGLSLInt = this._isGLSLInt; // 传递标记

        return result;
    }

    /**
     * 取模运算
     */
    mod(other: UInt | number): UInt
    {
        const result = new UInt();

        result.toGLSL = () =>
        {
            const left = formatOperand(this, '%', true, () => this.toGLSL());
            // 如果来自 GLSL int 类型的 builtin，不使用 u 后缀
            const right = typeof other === 'number'
                ? `${Math.floor(other)}${this._isGLSLInt ? '' : 'u'}`
                : formatOperand(other, '%', false, () => other.toGLSL());

            return `${left} % ${right}`;
        };
        result.toWGSL = () =>
        {
            const left = formatOperand(this, '%', true, () => this.toWGSL());
            const right = typeof other === 'number'
                ? `${Math.floor(other)}u`
                : formatOperand(other, '%', false, () => other.toWGSL());

            return `${left} % ${right}`;
        };
        result.dependencies = typeof other === 'number' ? [this] : [this, other];
        result._isGLSLInt = this._isGLSLInt; // 传递标记

        return result;
    }

    /**
     * 等于比较
     */
    equals(other: UInt | number): Bool
    {
        const result = new Bool();
        if (typeof other === 'number')
        {
            const intValue = Math.floor(other);
            // 如果来自 GLSL int 类型的 builtin，不使用 u 后缀
            result.toGLSL = () => `(${this.toGLSL()} == ${intValue}${this._isGLSLInt ? '' : 'u'})`;
            result.toWGSL = () => `(${this.toWGSL()} == ${intValue}u)`;
            result.dependencies = [this];
        }
        else
        {
            result.toGLSL = () => `(${this.toGLSL()} == ${other.toGLSL()})`;
            result.toWGSL = () => `(${this.toWGSL()} == ${other.toWGSL()})`;
            result.dependencies = [this, other];
        }

        return result;
    }

    /**
     * 加法（与 Float 的同名方法对称）
     *
     * @param other 另一个值或数字
     * @returns 结果
     */
    add(other: UInt | number): UInt
    {
        return this._arith(other, '+');
    }

    /**
     * 减法（无符号回绕，与 WGSL 一致）
     *
     * @param other 另一个值或数字
     * @returns 结果
     */
    subtract(other: UInt | number): UInt
    {
        return this._arith(other, '-');
    }

    /**
     * 乘法
     *
     * @param other 另一个值或数字
     * @returns 结果
     */
    multiply(other: UInt | number): UInt
    {
        return this._arith(other, '*');
    }

    /**
     * 左移（\`a << b\`）
     *
     * @param other 位移量（u32 或数字）
     * @returns 结果
     */
    /**
     * 位运算（GLSL / WGSL 同名运算符）
     *
     * @param other 另一个值
     * @param op 运算符（& | ^ >>）
     * @returns 结果
     */
    private _bit(other: UInt | number, op: string): UInt
    {
        const result = new UInt();
        const rhsGLSL = typeof other === 'number' ? `${Math.floor(other)}` : other.toGLSL();
        const rhsWGSL = typeof other === 'number' ? `${Math.floor(other)}u` : other.toWGSL();

        result.toGLSL = () => `(${this.toGLSL()} ${op} ${rhsGLSL})`;
        result.toWGSL = () => `(${this.toWGSL()} ${op} ${rhsWGSL})`;
        result.dependencies = typeof other === 'number' ? [this] : [this, other];

        return result;
    }

    /**
     * 右移（\`a >> b\`）
     *
     * @param other 位移量
     * @returns 结果
     */
    shiftRight(other: UInt | number): UInt
    {
        return this._bit(other, '>>');
    }

    /**
     * 按位与（\`a & b\`）
     *
     * @param other 另一个值
     * @returns 结果
     */
    bitAnd(other: UInt | number): UInt
    {
        return this._bit(other, '&');
    }

    /**
     * 按位或（\`a | b\`）
     *
     * @param other 另一个值
     * @returns 结果
     */
    bitOr(other: UInt | number): UInt
    {
        return this._bit(other, '|');
    }

    /**
     * 按位异或（\`a ^ b\`）
     *
     * @param other 另一个值
     * @returns 结果
     */
    bitXor(other: UInt | number): UInt
    {
        return this._bit(other, '^');
    }

    shiftLeft(other: UInt | number): UInt
    {
        const result = new UInt();
        const rhs = typeof other === 'number' ? `${other}u` : other.toWGSL();

        result.toGLSL = () => `(${this.toGLSL()} << ${typeof other === 'number' ? other : other.toGLSL()})`;
        result.toWGSL = () => `(${this.toWGSL()} << ${rhs})`;
        result.dependencies = typeof other === 'number' ? [this] : [this, other];

        return result;
    }

    /**
     * 取模
     *
     * @param other 另一个值或数字
     * @returns 结果
     */
    modulo(other: UInt | number): UInt
    {
        return this._arith(other, '%');
    }


    /**
     * 生成二元算术表达式
     *
     * @param other 另一个值或数字
     * @param op 运算符
     * @returns 结果
     */
    private _arith(other: UInt | number, op: string): UInt
    {
        const result = new UInt();
        const fmt = (v: UInt | number) => (typeof v === 'number' ? `${Math.floor(v)}u` : v.toGLSL());
        const fmtW = (v: UInt | number) => (typeof v === 'number' ? `${Math.floor(v)}u` : v.toWGSL());
        result.toGLSL = () => `(${this.toGLSL()} ${op} ${fmt(other)})`;
        result.toWGSL = () => `(${this.toWGSL()} ${op} ${fmtW(other)})`;
        result.dependencies = typeof other === 'number' ? [this] : [this, other];

        return result;
    }

    /**
     * 大于比较（与 Float 的同名方法对称；如点光源计数 `count > 0u`）
     *
     * @param other 另一个值或数字
     * @returns 比较结果
     */
    greaterThan(other: UInt | number): Bool
    {
        return this._compare(other, '>');
    }

    /**
     * 小于比较
     *
     * @param other 另一个值或数字
     * @returns 比较结果
     */
    lessThan(other: UInt | number): Bool
    {
        return this._compare(other, '<');
    }

    /**
     * 生成比较表达式
     *
     * @param other 另一个值或数字
     * @param op 比较运算符
     * @returns 比较结果
     */
    private _compare(other: UInt | number, op: string): Bool
    {
        const result = new Bool();
        if (typeof other === 'number')
        {
            const intValue = Math.floor(other);
            result.toGLSL = () => `(${this.toGLSL()} ${op} ${intValue}${this._isGLSLInt ? '' : 'u'})`;
            result.toWGSL = () => `(${this.toWGSL()} ${op} ${intValue}u)`;
            result.dependencies = [this];
        }
        else
        {
            result.toGLSL = () => `(${this.toGLSL()} ${op} ${other.toGLSL()})`;
            result.toWGSL = () => `(${this.toWGSL()} ${op} ${other.toWGSL()})`;
            result.dependencies = [this, other];
        }

        return result;
    }
}

/**
 * uint 构造函数
 */
export function uint(): UInt;
export function uint(value: number): UInt;
export function uint(other: IElement): UInt;
export function uint(...args: (number | IElement)[]): UInt
{
    return new (UInt as new (...args: (number | IElement)[]) => UInt)(...args);
}
