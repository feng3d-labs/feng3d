import { defineFeng3dViewer, FENG3D_VIEWER_EVENTS } from '@feng3d/addons/viewer';
import type { Feng3dViewerElement } from '@feng3d/addons/viewer';

/**
 * `<feng3d-viewer>` 示例（issue #125）。
 *
 * 一行脚本注册自定义元素，页面里就能用 HTML 标签加载仓库内已有的 glTF / GLB 模型。
 * 本示例展示的是 `/Horse.glb`（three.js 动画示例里的马，本版本只做静态摆姿 + 自动旋转）。
 * 打开 `auto-rotate` 从默认取景角度自动旋转。
 */
defineFeng3dViewer();

const viewer = document.getElementById('viewer') as Feng3dViewerElement;

viewer.addEventListener(FENG3D_VIEWER_EVENTS.ready, () =>
{
    console.log('[ViewerTest] feng3d-viewer ready');
});

viewer.addEventListener(FENG3D_VIEWER_EVENTS.error, (event) =>
{
    console.error('[ViewerTest] feng3d-viewer error', (event as CustomEvent).detail?.error);
});
