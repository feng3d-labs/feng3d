import { mat4TransformPoint3 } from '@feng3d/math';
import { describe, expect, it } from 'vitest';

// 必须最先：feng3d barrel 会拉起 @feng3d/webgpu，先 stub 全局（与 addons 其它 spec 同模式）
import './browser-stub';

import { parseFBX } from '../src/loaders/FBXLoader';

/**
 * issue #11 阶段 1：ASCII FBX 基础导入。
 *
 * 两个 Mesh 覆盖多 object、负索引闭合、IndexToDirect 法线/UV；Model 层级覆盖
 * Lcl Translation/Rotation/Scaling 与父子世界矩阵。所有输入均为内联字符串，
 * 不依赖大二进制资产。
 */
const TWO_OBJECT_ASCII_FBX = `
; FBX 7.4.0 project file
FBXHeaderExtension: {
    FBXHeaderVersion: 1003
    FBXVersion: 7400
}
Objects: {
    Geometry: 101, "Geometry::Panel", "Mesh" {
        Vertices: *12 {
            a: 0,0,0, 1,0,0, 1,1,0, 0,1,0
        }
        PolygonVertexIndex: *6 {
            a: 0,1,-3, 0,2,-4
        }
        LayerElementNormal: 0 {
            Version: 101
            Name: ""
            MappingInformationType: "ByPolygonVertex"
            ReferenceInformationType: "IndexToDirect"
            Normals: *12 {
                a: 0,0,1, 0,1,0, 1,0,0, 0,0,-1
            }
            NormalIndex: *6 {
                a: 0,1,2, 0,2,3
            }
        }
        LayerElementUV: 0 {
            Version: 101
            Name: "UVMap"
            MappingInformationType: "ByPolygonVertex"
            ReferenceInformationType: "IndexToDirect"
            UV: *8 {
                a: 0,0, 1,0, 1,1, 0,1
            }
            UVIndex: *6 {
                a: 0,1,2, 0,2,3
            }
        }
    }
    Geometry: 102, "Geometry::Marker", "Mesh" {
        Vertices: *9 {
            a: 0,0,0, 0,1,0, 1,0,0
        }
        PolygonVertexIndex: *3 {
            a: 0,1,-3
        }
    }
    Model: 201, "Model::Panel", "Mesh" {
        Version: 232
        Properties70: {
            P: "Lcl Translation", "Lcl Translation", "", "A", 0,0,0
            P: "Lcl Rotation", "Lcl Rotation", "", "A", 0,0,90
            P: "Lcl Scaling", "Lcl Scaling", "", "A", 2,2,2
        }
    }
    Model: 202, "Model::Marker", "Mesh" {
        Version: 232
        Properties70: {
            P: "Lcl Translation", "Lcl Translation", "", "A", 5,6,7
        }
    }
    Model: 203, "Model::Root", "Null" {
        Properties70: {
            P: "Lcl Translation", "Lcl Translation", "", "A", 10,20,30
            P: "Lcl Rotation", "Lcl Rotation", "", "A", 0,0,0
            P: "Lcl Scaling", "Lcl Scaling", "", "A", 1,1,1
        }
    }
}
Connections: {
    C: "OO",201,203
    C: "OO",202,0
    C: "OO",203,0
    C: "OO",101,201
    C: "OO",102,202
}
`;

describe('FBXLoader ASCII 阶段 1', () =>
{
    it('解析多 Geometry/Model、负索引、法线、UV 与节点 TRS', () =>
    {
        const result = parseFBX(TWO_OBJECT_ASCII_FBX);

        expect(result.geometries.map((item) => item.name)).toEqual(['Panel', 'Marker']);
        expect(result.nodes.map((node) => node.name)).toEqual(['Panel', 'Marker', 'Root']);
        expect(result.primitives).toHaveLength(2);
        expect(result.root.name).toBe('FBX Scene');

        const panel = result.geometries[0].geometry;
        // 两个三角形共享 0 号与 2 号角点；位置/法线/UV 三元组相同，因此保留 4 个输出顶点
        expect(panel.positions).toHaveLength(12);
        expect(panel.normals).toHaveLength(12);
        expect(panel.uvs).toHaveLength(8);
        expect(panel.indices).toHaveLength(6);

        const indices = panel.indices!;
        expect(indices).toEqual([0, 1, 2, 0, 2, 3]);

        const positionAt = (index: number) => panel.positions!.slice(index * 3, index * 3 + 3);
        expect(positionAt(indices[0])).toEqual([0, 0, 0]);
        expect(positionAt(indices[1])).toEqual([1, 0, 0]);
        expect(positionAt(indices[2])).toEqual([1, 1, 0]);
        expect(positionAt(indices[3])).toEqual([0, 0, 0]);
        expect(positionAt(indices[4])).toEqual([1, 1, 0]);
        expect(positionAt(indices[5])).toEqual([0, 1, 0]);
        expect(panel.normals!.slice(indices[1] * 3, indices[1] * 3 + 3)).toEqual([0, 1, 0]);
        expect(panel.uvs!.slice(indices[2] * 2, indices[2] * 2 + 2)).toEqual([1, 1]);

        const marker = result.geometries[1].geometry;
        expect(marker.positions).toHaveLength(9);
        expect(marker.indices).toEqual([0, 1, 2]);
        expect(marker.normals).toBeUndefined();
        expect(marker.uvs).toBeUndefined();

        const panelNode = result.nodes.find((node) => node.name === 'Panel')!;
        expect(panelNode.geometryIndex).toBe(0);
        expect(panelNode.parentIndex).toBe(2);
        const worldPoint = mat4TransformPoint3(panelNode.worldTransform, { x: 1, y: 0, z: 0 });
        expect(worldPoint.x).toBeCloseTo(10);
        expect(worldPoint.y).toBeCloseTo(22);
        expect(worldPoint.z).toBeCloseTo(30);

        const markerNode = result.nodes.find((node) => node.name === 'Marker')!;
        expect(markerNode.parentIndex).toBe(-1);
        expect(markerNode.localTransform.elements[12]).toBe(5);
        expect(markerNode.localTransform.elements[13]).toBe(6);
        expect(markerNode.localTransform.elements[14]).toBe(7);
    });

    it('识别 Kaydara FBX Binary 头并明确拒绝二进制', () =>
    {
        const bytes = new TextEncoder().encode('Kaydara FBX Binary  \0\x1a\0');

        expect(() => parseFBX(bytes.buffer)).toThrow(/暂不支持二进制.*Kaydara FBX Binary/);
    });

    it.each([
        ['空字符串', ''],
        ['空 ArrayBuffer', new ArrayBuffer(0)],
    ])('%s 报明确的空文件错误', (_label, input) =>
    {
        expect(() => parseFBX(input)).toThrow(/文件为空/);
    });

    it('缺少 Geometry 时报错而不是返回空结果', () =>
    {
        const text = `
            Objects: {
                Model: 1, "Model::Empty", "Null" {
                }
            }
            Connections: {
            }
        `;

        expect(() => parseFBX(text)).toThrow(/未找到 Geometry/);
    });
});
