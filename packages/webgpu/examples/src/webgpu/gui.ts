import type { GUI } from 'lil-gui';

/**
 * 刷新面板内所有控制器的显示。
 *
 * lil-gui 没有 dat.gui 的 GUI 级 `updateDisplay()`，只能逐个控制器刷新；用于程序化改动参数后
 * （如预设按钮改配置）立即把新值显示到面板上。
 *
 * @param gui 要刷新的面板
 */
export function updateGUI(gui: GUI)
{
    gui.controllersRecursive().forEach((controller) => controller.updateDisplay());
}
