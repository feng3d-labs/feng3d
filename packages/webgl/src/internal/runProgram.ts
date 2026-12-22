import { RenderPipeline } from '@feng3d/render-api';
import { getGLProgram } from '../caches/getGLProgram';
import { runColorTargetStates } from './runColorTargetStates';

export function runProgram(gl: WebGLRenderingContext, material: RenderPipeline)
{
    const program = getGLProgram(gl, material);

    gl.useProgram(program);

    // 顶点专用管线（如阴影 depth-only pass）没有 fragment 阶段
    runColorTargetStates(gl, material.fragment?.targets);
}

