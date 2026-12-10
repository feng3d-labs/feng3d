import { describe, expect, it } from 'vitest';
import { logicOrThrow, reactive } from '@feng3d/reactivity';
import { mat4GetPosition } from '@feng3d/math';
import { AnimationClip } from './AnimationClip';
import { PropertyClip } from './PropertyClip';
import './Animation';
import type { Object3D } from '../core/Object3D';
import '../core/Object3D';

/**
 * 时间驱动命令式动画（设计 4.5 唯一模型）：update 累加 time，
 * 采样值经响应式代理写入属性宿主（变更源头），变更驱动渲染链自动更新。
 */
describe('animation/imperative', () =>
{
    const makeClip = (): AnimationClip =>
    {
        const positionClip = new PropertyClip();
        positionClip.path = [];
        positionClip.propertyName = 'position';
        positionClip.type = 'Vector3';
        positionClip.times = [0, 1000];
        positionClip.values = [0, 0, 0, 10, 0, 0];

        const clip = new AnimationClip();
        clip.name = 'test';
        clip.length = 1000;
        clip.propertyClips = [positionClip];

        return clip;
    };

    const makeAnimatedObject = () =>
    {
        const obj = {
            __type__: 'Object3D',
            name: 'Animated',
            components: [{
                __type__: 'Animation',
                animation: makeClip(),
                time: 0,
                isplaying: true,
                playspeed: 1,
            }],
        } as unknown as Object3D;

        logicOrThrow(obj);   // entity logic：组件自动 init（effect 建立）

        return obj;
    };

    const makeRotationAnimatedObject = (end = [0, 0, 1, 0]) =>
    {
        const rotationClip = new PropertyClip();
        rotationClip.path = [];
        rotationClip.propertyName = 'rotation';
        rotationClip.type = 'Quaternion';
        rotationClip.interpolation = 'LINEAR';
        rotationClip.times = [0, 1000];
        rotationClip.values = [0, 0, 0, 1, ...end];

        const clip = new AnimationClip();
        clip.name = 'rotation';
        clip.length = 1000;
        clip.propertyClips = [rotationClip];

        const obj = {
            __type__: 'Object3D',
            name: 'AnimatedRotation',
            components: [{
                __type__: 'Animation',
                animation: clip,
                time: 0,
                isplaying: true,
                playspeed: 1,
            }],
        } as unknown as Object3D;

        logicOrThrow(obj);

        return obj;
    };

    it('update 推进 time 并经响应式写入数据字段', () =>
    {
        const obj = makeAnimatedObject();
        const animationComponent = obj.components![0] as unknown as { __type__: 'Animation' };
        const animationLogic = logicOrThrow(animationComponent) as unknown as { update: (interval: number) => void };

        animationLogic.update(500);   // 500ms → position.x = 5

        const objLogic = logicOrThrow(obj);
        expect(objLogic.position.x).toBe(5);
        // 变更驱动：矩阵链自动失效（写入经响应式代理）
        expect(mat4GetPosition(objLogic.local2world).x).toBe(5);
    });

    it('暂停（isplaying=false）停止推进与写入', () =>
    {
        const obj = makeAnimatedObject();
        const animationComponent = obj.components![0] as unknown as { __type__: 'Animation' };
        const animationLogic = logicOrThrow(animationComponent) as unknown as { update: (interval: number) => void };

        animationLogic.update(250);
        expect(logicOrThrow(obj).position.x).toBe(2.5);

        reactive(animationComponent as unknown as { isplaying: boolean }).isplaying = false;
        animationLogic.update(500);
        expect(logicOrThrow(obj).position.x).toBe(2.5);   // 未变
    });

    it('循环回绕：time 超过 length 取模', () =>
    {
        const obj = makeAnimatedObject();
        const animationComponent = obj.components![0] as unknown as { __type__: 'Animation' };
        const animationLogic = logicOrThrow(animationComponent) as unknown as { update: (interval: number) => void };

        animationLogic.update(1250);   // 1250ms → 回绕 250ms → x=2.5

        expect(logicOrThrow(obj).position.x).toBe(2.5);
    });

    it('四元数旋转曲线经 slerp 后转换为 Object3D 的欧拉 rotation', () =>
    {
        const obj = makeRotationAnimatedObject();
        const animationComponent = obj.components![0] as unknown as { __type__: 'Animation' };
        const animationLogic = logicOrThrow(animationComponent) as unknown as { update: (interval: number) => void };

        animationLogic.update(500);

        const rotation = logicOrThrow(obj).rotation;
        expect(rotation.x).toBeCloseTo(0, 6);
        expect(rotation.y).toBeCloseTo(0, 6);
        expect(rotation.z).toBeCloseTo(Math.PI / 2, 6);
    });

    it.each([
        ['x', [1, 0, 0, 0], 'x'],
        ['y', [0, 1, 0, 0], 'y'],
    ] as const)('四元数绕 %s 轴 90° 后写入对应欧拉分量', (_, end, axis) =>
    {
        const obj = makeRotationAnimatedObject([...end]);
        const animationComponent = obj.components![0] as unknown as { __type__: 'Animation' };
        const animationLogic = logicOrThrow(animationComponent) as unknown as { update: (interval: number) => void };

        animationLogic.update(500);

        expect(logicOrThrow(obj).rotation[axis]).toBeCloseTo(Math.PI / 2, 6);
    });
});
