/**
 * `@feng3d/addons/viewer` 入口（issue #125）。
 *
 * 只导出查看器相关 API，不聚合 `@feng3d/addons` 的几何体 / 加载器——这样「只想在页面里
 * 嵌一个 `<feng3d-viewer>`」的宿主可以按子路径引入，不必把整个 addons 几何库带进来。
 *
 * 用法与属性表见 `docs/FENG3D_VIEWER.md`。
 */
export {
    FENG3D_VIEWER_EVENTS,
    FENG3D_VIEWER_TAG,
    Feng3dViewerElement,
    defineFeng3dViewer,
} from './Feng3dViewerElement';
export {
    FENG3D_VIEWER_DEFAULT_HEIGHT,
    FENG3D_VIEWER_DEFAULT_WIDTH,
    parseViewerOptions,
} from './ViewerOptions';
export type { Feng3dViewerOptions, ViewerAttributesLike } from './ViewerOptions';
export { createViewerScene } from './ViewerScene';
export type { ViewerFrameRegistrar, ViewerSceneData, ViewerSceneLogic } from './ViewerScene';
export { loadViewerSource } from './ViewerSource';
export type { ViewerSource, ViewerSourceKind } from './ViewerSource';
