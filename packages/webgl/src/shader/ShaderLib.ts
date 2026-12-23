import { ShaderMacro } from './Macro';
import { shaderMacroUtils } from './ShaderMacroUtils';

export const shaderConfig: ShaderConfig = { shaders: {}, modules: {} };

/**
 * 着色器库，由shader.ts初始化
 */
export interface ShaderConfig
{
    shaders: {
        [shaderName: string]: {
            /**
             * 从glsl读取的vertex shader
             */
            vertex: string,
            /**
             * 从glsl读取的fragment shader
             */
            fragment: string,
        }
    },
    /**
     * shader 模块
     */
    modules: {
        [moduleName: string]: string
    }
}

/**
 * 渲染代码库
 */
export class ShaderLib
{
    get shaderConfig()
    {
        this._shaderConfig = this._shaderConfig || shaderConfig;

        return this._shaderConfig;
    }

    set shaderConfig(v)
    {
        this._shaderConfig = v;
    }

    private _shaderConfig: ShaderConfig;

    private _shaderCache: { [shaderName: string]: { vertex: string, fragment: string, vertexMacroVariables: string[], fragmentMacroVariables: string[] } } = {};

    /**
     * 获取带宏定义的着色器代码
     */
    getShaderCodeWithMacro(shaderName: string, shaderMacro: ShaderMacro)
    {
        // 获取着色器代码
        const result = this.getShader(shaderName);

        const vMacroCode = this.getMacroCode(result.vertexMacroVariables, shaderMacro);
        const vertex = vMacroCode + result.vertex;
        const fMacroCode = this.getMacroCode(result.fragmentMacroVariables, shaderMacro);
        const fragment = fMacroCode + result.fragment;

        return { vertex, fragment };
    }

    /**
     * 获取着色器代码
     */
    getShader(shaderName: string)
    {
        if (this._shaderCache[shaderName])
        {
            return this._shaderCache[shaderName];
        }

        const shader = this.shaderConfig.shaders[shaderName];
        //
        const vertex = this.uninclude(shader.vertex);
        //
        const fragment = this.uninclude(shader.fragment);
        const vertexMacroVariables = shaderMacroUtils.getMacroVariablesFromCode(vertex);
        const fragmentMacroVariables = shaderMacroUtils.getMacroVariablesFromCode(fragment);

        this._shaderCache[shaderName] = { vertex, fragment, vertexMacroVariables, fragmentMacroVariables };

        return this._shaderCache[shaderName];
    }

    /**
     * 展开 include
     */
    uninclude(shaderCode: string)
    {
        // #include 正则表达式
        const includeRegExp = /#include<(.+)>/g;
        //
        let match = includeRegExp.exec(shaderCode);

        while (match)
        {
            let moduleshader = this.shaderConfig.modules[match[1]];

            if (!moduleshader)
            {
                console.error(`无法找到着色器 ${match[1]}`);
            }
            moduleshader = this.uninclude(moduleshader);
            shaderCode = shaderCode.replace(match[0], moduleshader);
            includeRegExp.lastIndex = 0;
            match = includeRegExp.exec(shaderCode);
        }

        return shaderCode;
    }

    /**
     * 获取shader列表
     */
    getShaderNames()
    {
        return Object.keys(this.shaderConfig.shaders);
    }

    /**
     * 清除缓存
     */
    clearCache()
    {
        this._shaderCache = {};
    }

    getMacroCode(variables: string[], valueObj: object)
    {
        let macroHeader = '';

        variables.forEach((macroName) =>
        {
            const value = valueObj[macroName];

            if (typeof value === 'boolean')
            {
                value && (macroHeader += `#define ${macroName}\n`);
            }
            else if (typeof value === 'number')
            {
                macroHeader += `#define ${macroName} ${value}\n`;
            }
        });

        return macroHeader.length > 0 ? (`${macroHeader}\n`) : macroHeader;
    }
}

/** lazy-init 单例（R2：模块顶层不创建对象） */
let _shaderlib: ShaderLib | null = null;

function getShaderlib(): ShaderLib
{
    if (!_shaderlib) _shaderlib = new ShaderLib();

    return _shaderlib;
}

/**
 * shader 库（惰性单例代理；方法/属性委托给内部 ShaderLib 实例）。
 */
export const shaderlib: ShaderLib = {
    get shaderConfig() { return getShaderlib().shaderConfig; },
    set shaderConfig(v) { getShaderlib().shaderConfig = v; },
    getShaderCodeWithMacro(shaderName, shaderMacro) { return getShaderlib().getShaderCodeWithMacro(shaderName, shaderMacro); },
    getShader(shaderName) { return getShaderlib().getShader(shaderName); },
    uninclude(shaderCode) { return getShaderlib().uninclude(shaderCode); },
    getShaderNames() { return getShaderlib().getShaderNames(); },
    clearCache() { getShaderlib().clearCache(); },
    getMacroCode(variables, valueObj) { return getShaderlib().getMacroCode(variables, valueObj); },
} as unknown as ShaderLib;
