import { Quaternion, quatFromArray, quatLerp, Vector3, Vector3Like, vec3FromArray } from '@feng3d/math';

export class PropertyClip
{
    /**
     * 属性路径
     */
    path: PropertyClipPath;

    propertyName: string;

    /**
     * 关键帧之间的采样方式。
     *
     * `'linear'` 对数值、向量和四元数做线性插值；`'step'` 保持左关键帧值直到下一个关键帧。
     * 默认值保持历史行为（线性），供非 glTF 的既有动画数据继续使用。
     */
    interpolation: 'linear' | 'step' = 'linear';

    /**
     * 曲线类型。
     *
     * `'Numbers'` 是**数字数组**（每帧若干个数），用于 glTF 的 morph target 权重（`weights` 通道）——
     * 每帧分量数由 `values.length / times.length` 推出，`getValue` 返回该帧的切片。
     */
    type: 'Number' | 'Vector3' | 'Quaternion' | 'Numbers';

    times: number[];

    values: number[];

    getValue(cliptime: number)
    {
        const times = this.times;
        // 可能全部分支都没赋值（times 为空或区间不匹配），显式允许 undefined
        let propertyValue: number | number[] | Vector3 | Quaternion | undefined;
        if (cliptime <= times[0])
        {
            propertyValue = this.getpropertyValue(0)!;
        }
        else if (cliptime >= times[times.length - 1])
        {
            propertyValue = this.getpropertyValue(times.length - 1)!;
        }
        else if (this.interpolation === 'step')
        {
            for (let j = 0; j < times.length - 1; j++)
            {
                if (times[j] <= cliptime && cliptime < times[j + 1])
                {
                    propertyValue = this.getpropertyValue(j)!;
                    break;
                }
            }
        }
        else
        {
            for (let j = 0; j < times.length - 1; j++)
            {
                if (times[j] <= cliptime && cliptime < times[j + 1])
                {
                    propertyValue = this.interpolate(
                        this.getpropertyValue(j)!,
                        this.getpropertyValue(j + 1)!,
                        (cliptime - times[j]) / (times[j + 1] - times[j])
                    );
                    break;
                }
            }
        }

        return propertyValue;
    }

    private interpolate(prevalue: ClipPropertyType, nextValue: ClipPropertyType, factor: number)
    {
        let propertyValue: ClipPropertyType;
        // 数字数组（morph weights）最先判别：`typeof [] === 'object'`，若放到后面会被下面两个分支漏掉
        if (Array.isArray(prevalue))
        {
            const next = nextValue as number[];
            propertyValue = prevalue.map((v, i) => v * (1 - factor) + next[i] * factor);
        }
        // 阶段 C-e：`Quaternion` 的 class 已删除，`instanceof` 判别改成结构化判别（`w` 分量），
        // 语义等价——`Vector3` 没有 `w`，`number` 也不是对象。
        else if (typeof prevalue === 'object' && 'w' in prevalue)
        {
            propertyValue = { __type__: 'Quaternion', ...quatLerp(prevalue, nextValue as Quaternion, factor) };
        }
        else if (typeof prevalue === 'object' && 'x' in prevalue)
        {
            // 阶段 C-f：`Vector3` 的 class 已删除，`instanceof` 改成结构化判别（有 `x` 分量）；
            // 装配点显式补判别字段（纯函数层不产 `__type__`）
            const p = prevalue as Vector3Like;
            const n = nextValue as Vector3Like;

            propertyValue = { __type__: 'Vector3', x: p.x * (1 - factor) + n.x * factor, y: p.y * (1 - factor) + n.y * factor, z: p.z * (1 - factor) + n.z * factor };
        }
        else
        {
            propertyValue = (prevalue as number) * (1 - factor) + <number>nextValue * factor;
        }

        return propertyValue;
    }

    private getpropertyValue(index: number): ClipPropertyType | undefined
    {
        const values = this.values;
        if (this.type === 'Number')
        {
            return values[index];
        }
        if (this.type === 'Vector3')
        {
            return { __type__: 'Vector3', ...vec3FromArray(values, index * 3) };
        }
        if (this.type === 'Quaternion')
        {
            // 装配点显式补判别字段（纯函数缺省 out 是不带 `__type__` 的字面量）
            const quaternion: Quaternion = { __type__: 'Quaternion', ...quatFromArray(values, index * 4) };

            return quaternion;
        }
        if (this.type === 'Numbers')
        {
            const count = values.length / this.times.length;
            const start = index * count;

            return values.slice(start, start + count);
        }

        console.error(`未处理 动画数据类型 ${this.type}`);
        console.error(``);

        return undefined;
    }
}

/**
 * [time:number,value:number | Vector3 | Quaternion]
 */
export type ClipPropertyType = number | number[] | Vector3 | Quaternion;
export type PropertyClipPath = [PropertyClipPathItemType, string][];

export enum PropertyClipPathItemType
{
    Object3D,
    Component,
}
