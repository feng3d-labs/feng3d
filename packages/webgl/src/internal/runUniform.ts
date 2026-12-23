import { BufferBinding } from '@feng3d/render-api';
import { UniformItemInfo } from '../caches/getGLProgram';
import { GLUniformBufferType } from '../const/GLUniformType';

/**
 * 将绑定源（BufferBinding / Ref / Computed / feng3d 纯数据对象）转换为 WebGL uniform 可用的数组。
 *
 * @param source 绑定源
 * @returns 数值数组 / 类型化数组
 */
function toUniformData(source: unknown): any
{
    let value: any = source;
    let guard = 0;
    while (value && typeof value === 'object' && guard++ < 8
        && !Array.isArray(value) && !ArrayBuffer.isView(value)
        && 'value' in value && !('x' in value) && !('r' in value) && !('elements' in value))
    {
        value = value.value;
    }

    if (typeof value === 'number' || typeof value === 'boolean')
    {
        return [value];
    }
    if (Array.isArray(value) || ArrayBuffer.isView(value))
    {
        return value;
    }
    if (value && typeof value === 'object')
    {
        if (value.elements !== undefined)
        {
            return value.elements;
        }
        if (typeof value.toArray === 'function')
        {
            return value.toArray();
        }
        if (typeof value.x === 'number')
        {
            const components = [value.x];
            if (typeof value.y === 'number') components.push(value.y);
            if (typeof value.z === 'number') components.push(value.z);
            if (typeof value.w === 'number') components.push(value.w);

            return components;
        }
        if (typeof value.r === 'number')
        {
            const components = [value.r];
            if (typeof value.g === 'number') components.push(value.g);
            if (typeof value.b === 'number') components.push(value.b);
            if (typeof value.a === 'number') components.push(value.a);

            return components;
        }
    }

    return value;
}

/**
 * 设置环境Uniform数据
 */
export function runUniform(gl: WebGLRenderingContext, type: GLUniformBufferType, uniformInfo: UniformItemInfo, bufferBinding: BufferBinding)
{
    let data: any = toUniformData(bufferBinding);

    if (type.startsWith('BOOL') && Array.isArray(data))
    {
        data = data.map((item: unknown) => (typeof item === 'boolean' ? (item ? 1 : 0) : item));
    }
    if (typeof data === 'number' || typeof data === 'boolean')
    {
        data = [data];
    }
    const location = uniformInfo.location;

    switch (type)
    {
        case 'BOOL':
        case 'INT':
            gl.uniform1iv(location, data);
            break;
        case 'BOOL_VEC2':
        case 'INT_VEC2':
            gl.uniform2iv(location, data);
            break;
        case 'BOOL_VEC3':
        case 'INT_VEC3':
            gl.uniform3iv(location, data);
            break;
        case 'BOOL_VEC4':
        case 'INT_VEC4':
            gl.uniform4iv(location, data);
            break;
        case 'FLOAT':
            gl.uniform1fv(location, data);
            break;
        case 'FLOAT_VEC2':
            gl.uniform2fv(location, data);
            break;
        case 'FLOAT_VEC3':
            gl.uniform3fv(location, data);
            break;
        case 'FLOAT_VEC4':
            gl.uniform4fv(location, data);
            break;
        case 'FLOAT_MAT2':
            gl.uniformMatrix2fv(location, false, data);
            break;
        case 'FLOAT_MAT3':
            gl.uniformMatrix3fv(location, false, data);
            break;
        case 'FLOAT_MAT4':
            gl.uniformMatrix4fv(location, false, data);
            break;
        case 'UNSIGNED_INT':
            (gl as any as WebGL2RenderingContext).uniform1uiv(location, data);
            break;
        case 'UNSIGNED_INT_VEC2':
            (gl as any as WebGL2RenderingContext).uniform2uiv(location, data);
            break;
        case 'UNSIGNED_INT_VEC3':
            (gl as any as WebGL2RenderingContext).uniform3uiv(location, data);
            break;
        case 'UNSIGNED_INT_VEC4':
            (gl as any as WebGL2RenderingContext).uniform4uiv(location, data);
            break;
        case 'FLOAT_MAT2x3':
            (gl as any as WebGL2RenderingContext).uniformMatrix2x3fv(location, false, data);
            break;
        case 'FLOAT_MAT2x4':
            (gl as any as WebGL2RenderingContext).uniformMatrix2x4fv(location, false, data);
            break;
        case 'FLOAT_MAT3x2':
            (gl as any as WebGL2RenderingContext).uniformMatrix3x2fv(location, false, data);
            break;
        case 'FLOAT_MAT3x4':
            (gl as any as WebGL2RenderingContext).uniformMatrix3x4fv(location, false, data);
            break;
        case 'FLOAT_MAT4x2':
            (gl as any as WebGL2RenderingContext).uniformMatrix4x2fv(location, false, data);
            break;
        case 'FLOAT_MAT4x3':
            (gl as any as WebGL2RenderingContext).uniformMatrix4x3fv(location, false, data);
            break;
        default:
            console.error(`无法识别的uniform类型 ${uniformInfo.paths} ${type}`);
    }
}

