import { IStatement } from '../core/Statement';
import { getCurrentFunc } from '../core/currentFunc';
import { appendStatement } from '../core/blockStack';

/**
 * `discard`：丢弃当前片元（alpha 测试等）。
 *
 * 与其它语句一样挂到"当前最近的语句容器"（for 体 > if 体 > 函数体）。
 */
export function discard(): void
{
    const stmt: IStatement = {
        toGLSL: () => 'discard;',
        toWGSL: () => 'discard;',
    };

    // 挂到当前最近的语句容器（统一块栈顶 → 函数体）
    const currentFunc = getCurrentFunc();

    appendStatement(stmt);
    void currentFunc;
}
