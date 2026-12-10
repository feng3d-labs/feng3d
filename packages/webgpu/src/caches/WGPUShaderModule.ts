import { ChainMap } from '../utils/ChainMap';
import { trackCreate } from '../utils/GPUDeviceStats';

/**
 * GPU着色器模块管理器。
 */
export class WGPUShaderModule
{
    /**
     * 从设备以及着色器代码获得GPU着色器模块。
     *
     * @param device 设备。
     * @param code 着色器代码。
     * @returns GPU着色器模块。
     */
    static getGPUShaderModule(device: GPUDevice, code: string)
    {
        let gpuShaderModule = this.map.get([device, code]);

        if (gpuShaderModule) return gpuShaderModule;

        try
        {
            gpuShaderModule = device.createShaderModule({ code });
        }
        catch (e)
        {
            // 增强错误信息，明确指出是 WGSL 着色器编译错误
            const errorMessage = e instanceof Error ? e.message : String(e);
            const lines = code.split('\n');

            // 尝试从错误消息中提取行号
            const lineMatch = errorMessage.match(/line\s*(\d+)/i);
            const errorLine = lineMatch ? parseInt(lineMatch[1], 10) : null;

            // 构建详细错误输出
            const separator = '='.repeat(70);
            const errorOutput: string[] = [
                '',
                separator,
                '[WGSL Shader Compilation Error]',
                `Error: ${errorMessage}`,
                separator,
            ];

            if (errorLine !== null)
            {
                errorOutput.push('Code context:');
                const startLine = Math.max(0, errorLine - 3);
                const endLine = Math.min(lines.length, errorLine + 2);

                for (let i = startLine; i < endLine; i++)
                {
                    const lineNumber = (i + 1).toString().padStart(4, ' ');
                    const marker = (i + 1 === errorLine) ? '>>>' : '   ';

                    errorOutput.push(`${marker} ${lineNumber} | ${lines[i]}`);
                }
            }
            else
            {
                errorOutput.push('Full WGSL code:');
                lines.forEach((line, i) =>
                {
                    const lineNumber = (i + 1).toString().padStart(4, ' ');

                    errorOutput.push(`    ${lineNumber} | ${line}`);
                });
            }

            errorOutput.push(separator);
            errorOutput.push('');

            console.error(errorOutput.join('\n'));

            // 重新抛出带有更明确信息的错误（cause 保留原始异常链）
            throw new Error(`[WGSL Error] ${errorMessage}\n\nSee console for full shader code and context.`, { cause: e });
        }

        gpuShaderModule.getCompilationInfo().then((compilationInfo) =>
        {
            if (compilationInfo.messages.length > 0)
            {
                const lines = code.split('\n');

                compilationInfo.messages.forEach((message) =>
                {
                    const { type, lineNum, linePos, message: msg } = message;
                    const typeStr = type.toUpperCase();

                    // 获取错误行及上下文
                    const contextLines: string[] = [];
                    const startLine = Math.max(0, lineNum - 3);
                    const endLine = Math.min(lines.length, lineNum + 2);

                    for (let i = startLine; i < endLine; i++)
                    {
                        const lineNumber = (i + 1).toString().padStart(4, ' ');
                        const marker = (i + 1 === lineNum) ? '>>>' : '   ';

                        contextLines.push(`${marker} ${lineNumber} | ${lines[i]}`);

                        // 添加错误位置指示
                        if (i + 1 === lineNum && linePos > 0)
                        {
                            const pointer = ' '.repeat(linePos + 9) + '^';

                            contextLines.push(pointer);
                        }
                    }

                    const separator = '='.repeat(70);
                    const errorOutput = [
                        '',
                        separator,
                        `[WGSL ${typeStr}] Line ${lineNum}, Column ${linePos}`,
                        `Message: ${msg}`,
                        separator,
                        'Code context:',
                        ...contextLines,
                        separator,
                        '',
                    ].join('\n');

                    if (type === 'error')
                    {
                        console.error(errorOutput);
                    }
                    else if (type === 'warning')
                    {
                        console.warn(errorOutput);
                    }
                    else
                    {
                        console.info(errorOutput);
                    }
                });
            }
        }).catch((e) =>
        {
            // 设备丢失 / 被销毁时 `getCompilationInfo()` 会 reject（"Instance dropped" 一类）。
            // 原先没有 catch，这个 rejection 会变成 unhandled rejection（issue #154 记录的错误
            // 风暴之一）。这里如实记录一次后吞掉：着色器模块本身已创建，能编译时走上面的 then。
            console.error('[WGSL] 获取着色器编译信息失败（设备可能已丢失）：', e);
        });

        this.map.set([device, code], gpuShaderModule);
        // 着色器模块随 device 生命周期常驻缓存，只统计创建累计数（无对应释放）
        trackCreate(device, 'shaderModule');

        return gpuShaderModule;
    }

    /**
     * 实例缓存的存储（R2，issue #614：缓存一律 lazy-init，不在 import 时分配）。
     */
    private static _map: ChainMap<[GPUDevice, string], GPUShaderModule> | null = null;

    /** 实例缓存（首次访问时创建） */
    private static get map(): ChainMap<[GPUDevice, string], GPUShaderModule>
    {
        if (!WGPUShaderModule._map) WGPUShaderModule._map = new ChainMap();

        return WGPUShaderModule._map;
    }
}
