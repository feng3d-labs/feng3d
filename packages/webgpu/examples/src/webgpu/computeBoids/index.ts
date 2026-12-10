import { BindingResources, RenderObject, RenderPassDescriptor, Submit, VertexAttributes } from '@feng3d/webgpu';
import { ComputeObject, WebGPU } from '@feng3d/webgpu';
import GUI from 'lil-gui';

import { getComputeBoidsSpriteWGSL } from './sprite.tsl';
import { getUpdateSpritesWGSL } from './updateSprites.tsl';

const init = async (canvas: HTMLCanvasElement, gui: GUI) =>
{
    const devicePixelRatio = window.devicePixelRatio || 1;

    canvas.width = canvas.clientWidth * devicePixelRatio;
    canvas.height = canvas.clientHeight * devicePixelRatio;

    const webgpu = await new WebGPU().init();

    // prettier-ignore
    const vertexBufferData = new Float32Array([
        -0.01, -0.02, 0.01,
        -0.02, 0.0, 0.02,
    ]);

    const simParams = {
        deltaT: 0.04,
        rule1Distance: 0.1,
        rule2Distance: 0.025,
        rule3Distance: 0.025,
        rule1Scale: 0.02,
        rule2Scale: 0.05,
        rule3Scale: 0.005,
    };

    Object.keys(simParams).forEach((k) =>
    {
        gui.add(simParams, k as any);
    });

    const numParticles = 1500;
    const initialParticleData = new Float32Array(numParticles * 4);

    for (let i = 0; i < numParticles; ++i)
    {
        initialParticleData[4 * i + 0] = 2 * (Math.random() - 0.5);
        initialParticleData[4 * i + 1] = 2 * (Math.random() - 0.5);
        initialParticleData[4 * i + 2] = 2 * (Math.random() - 0.5) * 0.1;
        initialParticleData[4 * i + 3] = 2 * (Math.random() - 0.5) * 0.1;
    }

    const particleBuffers: Float32Array[] = new Array(2);

    for (let i = 0; i < 2; ++i)
    {
        particleBuffers[i] = initialParticleData.slice();
    }

    const computeBindingResources: BindingResources = {
        params: { value: simParams },
        particlesA: {
            bufferView: particleBuffers[0],
        },
        particlesB: {
            bufferView: particleBuffers[1],
        },
    };

    const computeObject0: ComputeObject = {
        pipeline: {
            compute: { code: getUpdateSpritesWGSL() },
        },
        bindingResources: computeBindingResources,
        workgroups: { workgroupCountX: Math.ceil(numParticles / 64) },
    };

    const computeObject1: ComputeObject = {
        ...computeObject0,
        bindingResources: {
            ...computeBindingResources,
            particlesA: {
                bufferView: particleBuffers[1],
            },
            particlesB: {
                bufferView: particleBuffers[0],
            },
        },
    };

    const renderPass: RenderPassDescriptor = {
        colorAttachments: [
            {
                view: { texture: { context: { canvasId: canvas.id } } },
                clearValue: [0.0, 0.0, 0.0, 1.0],
            },
        ],
    };

    const renderVertices: VertexAttributes = {
        a_particlePos: { data: particleBuffers[0], format: 'float32x2', offset: 0, arrayStride: 4 * 4, stepMode: 'instance' },
        a_particleVel: { data: particleBuffers[0], format: 'float32x2', offset: 2 * 4, arrayStride: 4 * 4, stepMode: 'instance' },
        a_pos: { data: vertexBufferData, format: 'float32x2' },
    };

    const renderObject: RenderObject = {
        pipeline: {
            vertex: { code: getComputeBoidsSpriteWGSL() }, fragment: { code: getComputeBoidsSpriteWGSL() },
            primitive: {
                cullFace: 'back',
            },
        },
        vertices: renderVertices,
        draw: { __type__: 'DrawVertex', vertexCount: 3, instanceCount: numParticles },
    };

    const renderObject1: RenderObject = {
        ...renderObject,
        draw: renderObject.draw,
        vertices: {
            ...renderVertices,
            a_particlePos: {
                ...renderVertices.a_particlePos!,
                data: particleBuffers[1],
            },
            a_particleVel: {
                ...renderVertices.a_particleVel!,
                data: particleBuffers[1],
            },
        },
    };

    let t = 0;

    const submits: Submit[] = [0, 1].map((i) =>
    {
        return {
            commandEncoders: [{
                passEncoders: [
                    { __type__: 'ComputePass', computeObjects: [[computeObject0, computeObject1][i]] },
                    { descriptor: renderPass, renderPassObjects: [[renderObject, renderObject1][(i + 1) % 2]] },
                ],
            }],
        };
    });

    function frame()
    {
        webgpu.submit(submits[t % 2]);

        ++t;

        requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
};

const panel = new GUI({ width: 310 });
const webgpuCanvas = document.getElementById('webgpu') as HTMLCanvasElement;

init(webgpuCanvas, panel);
