import { Buffer, VertexAttribute, vertexFormatMap } from '@feng3d/render-api';
import { getGLBuffer } from '../caches/getGLBuffer';
import { isWebGL2Context } from '../data/Capabilities';
import { reactive } from '@feng3d/reactivity';

export function runVertexAttribute(gl: WebGLRenderingContext, location: number, attribute: VertexAttribute)
{
    const { stepMode, format, data } = attribute;
    let { arrayStride, offset } = attribute;

    const glVertexFormat = vertexFormatMap[format];
    const { numComponents, normalized, type } = glVertexFormat;

    gl.enableVertexAttribArray(location);

    if (stepMode === 'instance')
    {
        if (isWebGL2Context(gl))
        {
            gl.vertexAttribDivisor(location, 1);
        }
        else
        {
            const extension = gl.getExtension('ANGLE_instanced_arrays');
            if (!extension)
            {
                throw new Error('[WebGL1] 不支持实例化绘制（缺少 ANGLE_instanced_arrays 扩展）');
            }

            extension.vertexAttribDivisorANGLE(location, 1);
        }
    }

    //
    arrayStride = arrayStride || glVertexFormat.byteSize;
    offset = data.byteOffset + (offset || 0);

    //
    const buffer = Buffer.getBuffer(data.buffer);

    if (!buffer.label)
    {
        reactive(buffer).label = (`顶点数据 ${autoVertexIndex++}`);
    }

    const webGLBuffer = getGLBuffer(gl, buffer, 'ARRAY_BUFFER', 'STATIC_DRAW');

    gl.bindBuffer(gl.ARRAY_BUFFER, webGLBuffer);

    //
    if (isWebGL2Context(gl) && (type === 'INT' || type === 'UNSIGNED_INT'))
    {
        gl.vertexAttribIPointer(location, numComponents, gl[type], arrayStride, offset);
    }
    else
    {
        gl.vertexAttribPointer(location, numComponents, gl[type], normalized, arrayStride, offset);
    }
}

let autoVertexIndex = 0;