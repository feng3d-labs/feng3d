import { IStatement } from '../core/Statement';
import { getCurrentFunc } from '../core/currentFunc';
import { appendStatement } from '../core/blockStack';

/**
 * `continue`：跳过本轮循环（WGSL 的 `continue;`）。
 *
 * 名字带下划线是因为 `continue` 是 JS 保留字。与 {@link discard} 一样挂到
 * "当前最近的语句容器"（for 体 > if 体 > 函数体）。
 */
export function continue_(): void
{
    const stmt: IStatement = {
        toGLSL: () => 'continue;',
        toWGSL: () => 'continue;',
    };

    // 挂到当前最近的语句容器（统一块栈顶 → 函数体）
    const currentFunc = getCurrentFunc();

    appendStatement(stmt);
    void currentFunc;
}
