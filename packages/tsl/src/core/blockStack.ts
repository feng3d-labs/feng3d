import type { IStatement } from './Statement';
import { getCurrentFunc } from './currentFunc';

/**
 * 统一的语句块栈（`if` / `else` / `for` / `while` / `switch case` 体共用）。
 *
 * 背景：原先 `if_` 与 `let_`/`assign` 各自维护 ifStack/forStack 且优先级不同
 * （`if_` 先看 forStack、`let_` 先看 ifStack），当 `if` 嵌在 `for` 中（或反之）时，
 * 声明会被挂到外层 `if`、错落在循环之后，生成引用未声明变量的 WGSL。
 * 改为单一嵌套栈后，「当前最近的语句容器」就是栈顶，语义与词法作用域一致。
 *
 * @internal
 */
export interface StatementContainer
{
    addStatement(statement: IStatement): void;
}

const blockStack: StatementContainer[] = [];

/** 压入一个语句块（进入 if/for/while/case 体）。 */
export function pushStatementBlock(container: StatementContainer): void
{
    blockStack.push(container);
}

/** 弹出当前语句块。 */
export function popStatementBlock(): void
{
    blockStack.pop();
}

/** 取当前语句块（栈顶），无嵌套块时返回 null（语句挂到函数体）。 */
export function getCurrentStatementBlock(): StatementContainer | null
{
    return blockStack[blockStack.length - 1] ?? null;
}

/**
 * 把语句挂到当前最近容器（块栈顶 → 函数体）。
 *
 * @returns 是否已挂载（当前无函数上下文时返回 false）
 */
export function appendStatement(statement: IStatement): boolean
{
    const currentFunc = getCurrentFunc();

    if (!currentFunc) return false;
    const block = getCurrentStatementBlock();

    if (block) block.addStatement(statement);
    else currentFunc.statements.push(statement);

    return true;
}
