/**
 * 是否是 GitHub Pages 上的只读编辑器预览。
 *
 * Pages 没有 Node 宿主，因此 `/preview/editor/` 必须跳过宿主探测、项目读写和 AI 桥接。
 * 预览仍使用编辑器内置默认场景，面板、层级与属性浏览能力保留。
 *
 * @param pathname 页面路径；默认读取浏览器当前路径
 * @returns 位于编辑器静态预览路径时为 `true`
 */
export function isStaticPreview(pathname: string = globalThis.location?.pathname ?? ''): boolean
{
    return /(^|\/)preview\/editor(?:\/|$)/.test(pathname);
}
