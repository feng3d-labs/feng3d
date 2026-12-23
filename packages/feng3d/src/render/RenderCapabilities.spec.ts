import { describe, expect, it } from 'vitest';
import type { WebGLCapabilities } from '@feng3d/webgl';
import {
    getWebGLRenderCapabilities,
    getWebGPURenderCapabilities,
    WEBGPU_RENDER_CAPABILITIES,
} from './RenderCapabilities';

const WEBGL2_CAPS: WebGLCapabilities = {
    webglVersion: 2,
    glslVersion: 2,
    uniformBuffers: true,
    explicitAttributeLocations: true,
    uintTypes: true,
    integerSamplers: true,
    textureArrays: true,
    texture3D: true,
    comparisonSamplers: true,
    texelFetch: true,
    textureLod: true,
    textureSize: true,
    derivatives: true,
    vertexId: true,
    instancedArrays: true,
    vertexArrayObject: true,
    uintLoops: true,
    compute: false,
    shadowMap: true,
    pbr: true,
    pointSpotLights: true,
    envMap: true,
};

const WEBGL1_CAPS: WebGLCapabilities = {
    webglVersion: 1,
    glslVersion: 1,
    uniformBuffers: false,
    explicitAttributeLocations: false,
    uintTypes: false,
    integerSamplers: false,
    textureArrays: false,
    texture3D: false,
    comparisonSamplers: false,
    texelFetch: false,
    textureLod: false,
    textureSize: false,
    derivatives: false,
    vertexId: false,
    instancedArrays: false,
    vertexArrayObject: false,
    uintLoops: false,
    compute: false,
    shadowMap: false,
    pbr: true,
    pointSpotLights: false,
    envMap: false,
};

describe('统一渲染能力矩阵（WebGPU / WebGL2 / WebGL1）', () =>
{
    it('WebGPU：WGSL + compute/storage/atomics/indirect，完整增强特性', () =>
    {
        const caps = getWebGPURenderCapabilities();

        expect(caps).toBe(WEBGPU_RENDER_CAPABILITIES);
        expect(caps.backend).toBe('webgpu');
        expect(caps.shadingLanguage).toBe('wgsl');
        expect(caps.wgsl).toBe(true);
        expect(caps.glslEs3).toBe(false);
        expect(caps.glslEs1).toBe(false);
        expect(caps.compute).toBe(true);
        expect(caps.storageBuffers).toBe(true);
        expect(caps.atomics).toBe(true);
        expect(caps.indirectDraw).toBe(true);
        expect(caps.transformFeedback).toBe(false);
        expect(caps.shadowMap).toBe(true);
        expect(caps.pointSpotLights).toBe(true);
        expect(caps.envMap).toBe(true);
        expect(caps.pbr).toBe(true);
        expect(caps.forwardBatch).toBe(true);
    });

    it('WebGL2：GLSL ES3.00，无 compute/storage/atomics/indirect，完整图形增强特性', () =>
    {
        const caps = getWebGLRenderCapabilities(WEBGL2_CAPS);

        expect(caps.backend).toBe('webgl2');
        expect(caps.shadingLanguage).toBe('glsl-es3');
        expect(caps.wgsl).toBe(false);
        expect(caps.glslEs3).toBe(true);
        expect(caps.glslEs1).toBe(true);
        expect(caps.compute).toBe(false);
        expect(caps.storageBuffers).toBe(false);
        expect(caps.atomics).toBe(false);
        expect(caps.indirectDraw).toBe(false);
        expect(caps.transformFeedback).toBe(true);
        expect(caps.uniformBlocks).toBe(true);
        expect(caps.uintTypes).toBe(true);
        expect(caps.shadowMap).toBe(true);
        expect(caps.pointSpotLights).toBe(true);
        expect(caps.envMap).toBe(true);
        expect(caps.pbr).toBe(true);
        expect(caps.forwardBatch).toBe(false);
    });

    it('WebGL1：GLSL ES1.00 能力子集，显式标明降级与不支持项', () =>
    {
        const caps = getWebGLRenderCapabilities(WEBGL1_CAPS);

        expect(caps.backend).toBe('webgl1');
        expect(caps.shadingLanguage).toBe('glsl-es1');
        expect(caps.wgsl).toBe(false);
        expect(caps.glslEs3).toBe(false);
        expect(caps.glslEs1).toBe(true);
        expect(caps.compute).toBe(false);
        expect(caps.storageBuffers).toBe(false);
        expect(caps.atomics).toBe(false);
        expect(caps.indirectDraw).toBe(false);
        expect(caps.transformFeedback).toBe(false);
        expect(caps.uniformBlocks).toBe(false);
        expect(caps.uintTypes).toBe(false);
        expect(caps.textureArrays).toBe(false);
        expect(caps.texture3D).toBe(false);
        expect(caps.integerSamplers).toBe(false);
        expect(caps.comparisonSamplers).toBe(false);
        expect(caps.vertexId).toBe(false);
        expect(caps.shadowMap).toBe(false);
        expect(caps.pointSpotLights).toBe(false);
        expect(caps.envMap).toBe(false);
        expect(caps.pbr).toBe(true);
        expect(caps.forwardBatch).toBe(false);
    });
});
