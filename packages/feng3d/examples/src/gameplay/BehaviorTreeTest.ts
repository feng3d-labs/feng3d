import { BehaviorStatus, createBehaviorTree, createBlackboard } from 'feng3d';
import type { BehaviorNodeData, BehaviorNodeSnapshot, BehaviorTickContext, Blackboard } from 'feng3d';

/**
 * 行为树示例（阶段 1 验收页）：巡逻 → 发现 → 追击 → 攻击 → 丢失目标后回到巡逻。
 *
 * 纯 2D canvas 演示，不依赖 WebGPU，也不依赖引擎每帧对象：
 *
 * - 行为树由 `{ type: 'selector', children: [...] }` 的**纯数据声明**构建；
 * - 条件 / 行为回调通过名字注册，所有状态放在黑板里；
 * - 页面自己按固定步长调用 `tree.tick(1 / 60)`，与引擎时钟无关；
 * - 右侧面板直接消费 `tree.getSnapshot()`：节点状态与 `active` 高亮都来自行为树本身。
 *
 * URL 参数（便于截图 / 验收）：
 * - `?frame=420` 先同步推进到第 420 帧再定格，输出确定画面；
 * - `?paused=1` 从第 0 帧直接暂停。
 *
 * 操作：空格暂停 / 继续，R 重置。
 */

interface Vec2
{
    x: number;
    y: number;
}

const WORLD_WIDTH = 1200;
const WORLD_HEIGHT = 700;
const VISION_RADIUS = 260;
const ATTACK_RANGE = 70;
const ATTACK_CONFIRM_TICKS = 40;
const PATROL_SPEED = 90;
const CHASE_SPEED = 120;
const FIXED_DELTA_TIME = 1 / 60;
const TARGET_CYCLE = 1200;

const PATROL_WAYPOINTS: readonly Vec2[] = [
    { x: 220, y: 200 },
    { x: 420, y: 200 },
    { x: 420, y: 480 },
    { x: 220, y: 480 },
];

const NODE_TYPE_LABELS: Readonly<Record<string, string>> = {
    sequence: '顺序',
    selector: '选择',
    parallel: '并行',
    inverter: '取反',
    repeater: '重复',
    condition: '条件',
    action: '行为',
};

const STATUS_COLORS: Readonly<Record<BehaviorStatus, string>> = {
    [BehaviorStatus.Success]: '#3ddc84',
    [BehaviorStatus.Failure]: '#ff6b6b',
    [BehaviorStatus.Running]: '#4aa3ff',
};

const STATUS_LABELS: Readonly<Record<BehaviorStatus, string>> = {
    [BehaviorStatus.Success]: '成功',
    [BehaviorStatus.Failure]: '失败',
    [BehaviorStatus.Running]: '执行中',
};

/** 目标在确定性轨迹上的位置：进入视野 → 停留 → 向右冲刺脱离视野 → 等待下一轮。 */
function targetPositionAt(frame: number): Vec2
{
    const phase = frame % TARGET_CYCLE;

    if (phase < 300)
    {
        const t = phase / 300;

        return { x: 760 + (360 - 760) * t, y: 260 + (300 - 260) * t };
    }
    if (phase < 600)
    {
        const angle = ((phase - 300) / 300) * Math.PI * 2;

        return { x: 360 + Math.cos(angle) * 40, y: 300 + Math.sin(angle) * 40 };
    }

    if (phase < 750)
    {
        const t = (phase - 600) / 150;

        return { x: 360 + (1060 - 360) * t, y: 300 };
    }

    return { x: 1060, y: 300 };
}

const BEHAVIOR_TREE_DATA: BehaviorNodeData = {
    type: 'selector',
    id: 'root',
    name: 'AI 根节点',
    children: [
        {
            type: 'sequence',
            id: 'chaseBranch',
            name: '追击分支',
            children: [
                {
                    type: 'condition',
                    id: 'canSeeTarget',
                    name: '发现目标',
                    condition: 'canSeeTarget',
                },
                {
                    type: 'sequence',
                    id: 'engage',
                    name: '追击与攻击',
                    children: [
                        { type: 'action', id: 'chase', name: '追击', action: 'chaseTarget' },
                        { type: 'action', id: 'attack', name: '攻击', action: 'attackTarget' },
                    ],
                },
            ],
        },
        { type: 'action', id: 'patrol', name: '巡逻', action: 'patrol' },
    ],
};

/**
 * 读取黑板上的必需键；缺失说明演示初始化有 bug，直接抛出便于定位。
 *
 * @param blackboard 黑板
 * @param key 键名
 * @returns 键对应的值
 */
function requireValue<T>(blackboard: Blackboard, key: string): T
{
    const value = blackboard.get<T>(key);

    if (value === undefined) throw new Error(`行为树示例缺少黑板键 ${key}`);

    return value;
}

/**
 * 让一个点按速度朝目标移动一步。
 *
 * @param from 被移动的点（原地修改）
 * @param to 目标点
 * @param speed 速度（世界单位 / 秒）
 * @param deltaTime 时间步长（秒）
 * @returns 本次移动后是否已经到达目标
 */
function moveTowards(from: Vec2, to: Vec2, speed: number, deltaTime: number): boolean
{
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const distance = Math.hypot(dx, dy);

    if (distance < 1e-6) return true;

    const step = Math.min(distance, speed * deltaTime);

    from.x += (dx / distance) * step;
    from.y += (dy / distance) * step;

    return distance - step < 1e-6;
}

/**
 * 两点距离。
 *
 * @param a 点 a
 * @param b 点 b
 * @returns 欧氏距离
 */
function distanceBetween(a: Vec2, b: Vec2): number
{
    return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * 条件：目标是否在视野半径内。
 *
 * @param context tick 上下文
 * @returns 在视野内返回 `true`
 */
function canSeeTarget(context: BehaviorTickContext): boolean
{
    const guard = requireValue<Vec2>(context.blackboard, 'guard');
    const target = requireValue<Vec2>(context.blackboard, 'target');

    return distanceBetween(guard, target) <= VISION_RADIUS;
}

/**
 * 行为：向目标移动；进入攻击距离后返回成功，把执行权交给「攻击」节点。
 *
 * @param context tick 上下文
 * @returns 执行状态
 */
function chaseTarget(context: BehaviorTickContext): BehaviorStatus
{
    const { blackboard, deltaTime } = context;
    const guard = requireValue<Vec2>(blackboard, 'guard');
    const target = requireValue<Vec2>(blackboard, 'target');
    const distance = distanceBetween(guard, target);

    if (distance > VISION_RADIUS)
    {
        blackboard.set('aiState', '目标丢失 · 返回巡逻');

        return BehaviorStatus.Failure;
    }

    if (distance > ATTACK_RANGE)
    {
        moveTowards(guard, target, CHASE_SPEED, deltaTime);
        blackboard.set('aiState', '发现目标 · 追击');

        return BehaviorStatus.Running;
    }

    blackboard.set('aiState', '发现目标 · 进入攻击距离');

    return BehaviorStatus.Success;
}

/**
 * 行为：目标在攻击距离内时累计攻击帧数，达到阈值返回成功。
 *
 * @param context tick 上下文
 * @returns 执行状态
 */
function attackTarget(context: BehaviorTickContext): BehaviorStatus
{
    const { blackboard } = context;
    const guard = requireValue<Vec2>(blackboard, 'guard');
    const target = requireValue<Vec2>(blackboard, 'target');

    if (distanceBetween(guard, target) > ATTACK_RANGE)
    {
        blackboard.set('attackTicks', 0);

        return BehaviorStatus.Failure;
    }

    const ticks = (blackboard.get<number>('attackTicks') ?? 0) + 1;

    blackboard.set('attackTicks', ticks);
    blackboard.set('aiState', `发现目标 · 攻击 ${ticks}/${ATTACK_CONFIRM_TICKS}`);

    if (ticks >= ATTACK_CONFIRM_TICKS)
    {
        blackboard.set('attackTicks', 0);

        return BehaviorStatus.Success;
    }

    return BehaviorStatus.Running;
}

/**
 * 行为：沿巡逻路点循环移动，始终返回 Running（持续行为）。
 *
 * @param context tick 上下文
 * @returns 执行状态
 */
function patrol(context: BehaviorTickContext): BehaviorStatus
{
    const { blackboard, deltaTime } = context;
    const guard = requireValue<Vec2>(blackboard, 'guard');
    const waypoints = requireValue<readonly Vec2[]>(blackboard, 'patrolWaypoints');
    let index = blackboard.get<number>('patrolIndex') ?? 0;

    if (moveTowards(guard, waypoints[index], PATROL_SPEED, deltaTime))
    {
        index = (index + 1) % waypoints.length;
        blackboard.set('patrolIndex', index);
    }

    blackboard.set('aiState', `巡逻 → 路点 ${index + 1}/${waypoints.length}`);

    return BehaviorStatus.Running;
}

const blackboard = createBlackboard({
    guard: { x: PATROL_WAYPOINTS[0].x, y: PATROL_WAYPOINTS[0].y } as Vec2,
    target: targetPositionAt(0) as Vec2,
    patrolWaypoints: PATROL_WAYPOINTS,
    patrolIndex: 0,
    attackTicks: 0,
    aiState: '巡逻',
});

const tree = createBehaviorTree(BEHAVIOR_TREE_DATA, {
    blackboard,
    conditions: { canSeeTarget },
    actions: { chaseTarget, attackTarget, patrol },
});

const canvas = document.getElementById('scene') as HTMLCanvasElement;
const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;

const params = new URLSearchParams(location.search);
const freezeFrame = params.has('frame') ? Math.max(0, Number.parseInt(params.get('frame') ?? '0', 10) || 0) : null;

let frame = 0;
let paused = freezeFrame !== null || params.get('paused') === '1';
let viewWidth = 0;
let viewHeight = 0;
let sceneWidth = 0;
let scale = 1;
let offsetX = 0;
let offsetY = 0;
let sidebarWidth = 320;

/**
 * 调整画布尺寸与场景缩放，保证世界坐标完整落在左侧场景区。
 */
function resize(): void
{
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    viewWidth = window.innerWidth;
    viewHeight = window.innerHeight;
    sidebarWidth = Math.min(360, Math.max(300, viewWidth * 0.27));
    sceneWidth = Math.max(320, viewWidth - sidebarWidth);

    canvas.width = Math.floor(viewWidth * dpr);
    canvas.height = Math.floor(viewHeight * dpr);
    canvas.style.width = `${viewWidth}px`;
    canvas.style.height = `${viewHeight}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    scale = Math.min(sceneWidth / WORLD_WIDTH, viewHeight / WORLD_HEIGHT) * 0.92;
    offsetX = (sceneWidth - WORLD_WIDTH * scale) / 2;
    offsetY = (viewHeight - WORLD_HEIGHT * scale) / 2;
}

/**
 * 推进一帧：更新目标轨迹，然后手动 tick 一次行为树。
 */
function simulateStep(): void
{
    frame += 1;
    blackboard.set('target', targetPositionAt(frame));
    tree.tick(FIXED_DELTA_TIME);
}

/**
 * 重置演示到第 0 帧（黑板内容与行为树状态一起复位）。
 */
function resetDemo(): void
{
    frame = 0;
    blackboard.set('guard', { x: PATROL_WAYPOINTS[0].x, y: PATROL_WAYPOINTS[0].y } as Vec2);
    blackboard.set('target', targetPositionAt(0));
    blackboard.set('patrolIndex', 0);
    blackboard.set('attackTicks', 0);
    blackboard.set('aiState', '巡逻');
    tree.reset();
}

/**
 * 在场景坐标系里画世界。
 */
function drawScene(): void
{
    const guard = requireValue<Vec2>(blackboard, 'guard');
    const target = requireValue<Vec2>(blackboard, 'target');
    const distance = distanceBetween(guard, target);
    const aiState = blackboard.get<string>('aiState') ?? '';
    const chasing = aiState.startsWith('发现目标');
    const visionColor = chasing ? 'rgba(255, 138, 76, 0.20)' : 'rgba(74, 163, 255, 0.14)';

    ctx.save();
    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);

    ctx.fillStyle = '#101725';
    ctx.fillRect(0, 0, WORLD_WIDTH, WORLD_HEIGHT);

    ctx.strokeStyle = 'rgba(120, 145, 180, 0.12)';
    ctx.lineWidth = 1;
    for (let x = 0; x <= WORLD_WIDTH; x += 100)
    {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, WORLD_HEIGHT);
        ctx.stroke();
    }
    for (let y = 0; y <= WORLD_HEIGHT; y += 100)
    {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(WORLD_WIDTH, y);
        ctx.stroke();
    }

    // 巡逻路线
    ctx.strokeStyle = 'rgba(74, 163, 255, 0.35)';
    ctx.lineWidth = 2;
    ctx.setLineDash([10, 8]);
    ctx.beginPath();
    PATROL_WAYPOINTS.forEach((point, index) =>
    {
        if (index === 0) ctx.moveTo(point.x, point.y);
        else ctx.lineTo(point.x, point.y);
    });
    ctx.closePath();
    ctx.stroke();
    ctx.setLineDash([]);

    for (const point of PATROL_WAYPOINTS)
    {
        ctx.fillStyle = 'rgba(74, 163, 255, 0.45)';
        ctx.beginPath();
        ctx.arc(point.x, point.y, 5, 0, Math.PI * 2);
        ctx.fill();
    }

    // 视野
    ctx.fillStyle = visionColor;
    ctx.beginPath();
    ctx.arc(guard.x, guard.y, VISION_RADIUS, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = chasing ? 'rgba(255, 138, 76, 0.7)' : 'rgba(74, 163, 255, 0.55)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // 攻击连线
    if (distance <= ATTACK_RANGE)
    {
        ctx.strokeStyle = 'rgba(255, 107, 107, 0.9)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(guard.x, guard.y);
        ctx.lineTo(target.x, target.y);
        ctx.stroke();
    }

    // 目标
    ctx.fillStyle = '#ffb04a';
    ctx.beginPath();
    ctx.arc(target.x, target.y, 16, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#2a1a08';
    ctx.lineWidth = 3;
    ctx.stroke();

    // 守卫
    ctx.fillStyle = chasing ? '#ff8a4c' : '#4aa3ff';
    ctx.beginPath();
    ctx.arc(guard.x, guard.y, 20, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#08111f';
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.fillStyle = '#e8eef9';
    ctx.font = '600 18px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.fillText('守卫', guard.x, guard.y + 46);
    ctx.fillStyle = '#ffd9a3';
    ctx.fillText('目标', target.x, target.y - 28);
    ctx.textAlign = 'left';

    ctx.restore();
}

/**
 * 画一个状态色点。
 *
 * @param x 圆心 x
 * @param y 圆心 y
 * @param status 节点状态
 */
function drawStatusDot(x: number, y: number, status: BehaviorStatus | undefined): void
{
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fillStyle = status ? STATUS_COLORS[status] : '#46536a';
    ctx.fill();
}

/**
 * 画右侧行为树面板（直接消费 `getSnapshot()`）。
 *
 * @param snapshot 行为树快照
 */
function drawTreePanel(snapshot: ReturnType<typeof tree.getSnapshot>): void
{
    const panelX = sceneWidth;
    const padding = 20;
    const treeTop = 244;

    ctx.fillStyle = '#0b101a';
    ctx.fillRect(panelX, 0, viewWidth - panelX, viewHeight);

    ctx.fillStyle = '#e8eef9';
    ctx.font = '700 17px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillText('行为树 · Behavior Tree', panelX + padding, 42);

    ctx.fillStyle = '#7f8ca3';
    ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillText('节点状态来自 tree.getSnapshot()', panelX + padding, 64);

    // 顶部 HUD
    const aiState = blackboard.get<string>('aiState') ?? '—';
    const guard = requireValue<Vec2>(blackboard, 'guard');
    const target = requireValue<Vec2>(blackboard, 'target');
    const distance = distanceBetween(guard, target);
    const patrolIndex = blackboard.get<number>('patrolIndex') ?? 0;
    const rootStatus = tree.root.status;

    drawStatusDot(panelX + padding + 5, 100, rootStatus);
    ctx.fillStyle = '#c6d2e5';
    ctx.font = '13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillText(`根节点：${rootStatus ? STATUS_LABELS[rootStatus] : '未执行'}`, panelX + padding + 20, 105);

    ctx.fillStyle = '#9fb0c9';
    ctx.font = '13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillText(`AI 状态：${aiState}`, panelX + padding, 134);
    ctx.fillText(`帧 ${frame} · tick ${tree.tickCount}`, panelX + padding, 156);
    ctx.fillText(`目标距离 ${distance.toFixed(1)} · 巡逻路点 ${patrolIndex + 1}/${PATROL_WAYPOINTS.length}`, panelX + padding, 178);

    // 节点列表
    snapshot.nodes.forEach((node: BehaviorNodeSnapshot, index: number) =>
    {
        const rowY = treeTop + index * 34;
        const indent = node.depth * 18;

        if (node.active)
        {
            ctx.fillStyle = 'rgba(74, 163, 255, 0.14)';
            ctx.fillRect(panelX + padding - 8, rowY - 18, viewWidth - panelX - padding * 2 + 16, 30);
        }

        // 深度引导线
        ctx.strokeStyle = 'rgba(120, 145, 180, 0.25)';
        ctx.lineWidth = 1;
        for (let depth = 0; depth < node.depth; depth++)
        {
            const guideX = panelX + padding + 3 + depth * 18;
            ctx.beginPath();
            ctx.moveTo(guideX, rowY - 22);
            ctx.lineTo(guideX, rowY + 8);
            ctx.stroke();
        }

        drawStatusDot(panelX + padding + 3 + indent, rowY - 5, node.status);

        const dim = node.active ? '#e8eef9' : '#8b98ad';
        ctx.fillStyle = dim;
        ctx.font = '700 13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.fillText(node.name ?? node.id, panelX + padding + 18 + indent, rowY);

        ctx.fillStyle = '#66758c';
        ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        const typeLabel = `${NODE_TYPE_LABELS[node.type] ?? node.type} · ${node.id}`;
        ctx.fillText(typeLabel, panelX + padding + 18 + indent, rowY + 13);

        if (node.status)
        {
            ctx.fillStyle = STATUS_COLORS[node.status];
            ctx.textAlign = 'right';
            ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
            ctx.fillText(STATUS_LABELS[node.status], viewWidth - padding, rowY);
            ctx.textAlign = 'left';
        }
    });

    // 图例与操作
    const legendY = treeTop + snapshot.nodes.length * 34 + 24;

    ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    const legend: Array<[BehaviorStatus, string]> = [
        [BehaviorStatus.Running, '执行中'],
        [BehaviorStatus.Success, '成功'],
        [BehaviorStatus.Failure, '失败'],
    ];
    let legendX = panelX + padding;

    for (const [status, label] of legend)
    {
        drawStatusDot(legendX + 4, legendY, status);
        ctx.fillStyle = '#8b98ad';
        ctx.fillText(label, legendX + 14, legendY + 4);
        legendX += 84;
    }

    ctx.fillStyle = '#66758c';
    ctx.fillText('高亮行 = 本次 tick 访问过的节点', panelX + padding, legendY + 30);
    ctx.fillText('空格暂停 / 继续 · R 重置', panelX + padding, legendY + 52);
    ctx.fillText('URL ?frame=N 定格到第 N 帧', panelX + padding, legendY + 74);

    if (paused)
    {
        ctx.fillStyle = 'rgba(255, 176, 74, 0.16)';
        ctx.fillRect(panelX + padding - 8, 184, viewWidth - panelX - padding * 2 + 16, 22);
        ctx.fillStyle = '#ffb04a';
        ctx.fillText('已暂停（空格继续）', panelX + padding, 199);
    }
}

/**
 * 整页渲染一帧。
 */
function render(): void
{
    if (viewWidth === 0) return;

    ctx.clearRect(0, 0, viewWidth, viewHeight);
    drawScene();
    drawTreePanel(tree.getSnapshot());
}

window.addEventListener('resize', () =>
{
    resize();
    render();
});

window.addEventListener('keydown', (event) =>
{
    if (event.key === ' ')
    {
        paused = !paused;
        event.preventDefault();
    }
    else if (event.key === 'r' || event.key === 'R')
    {
        resetDemo();
        render();
    }
});

function loop(): void
{
    if (!paused) simulateStep();
    render();
    requestAnimationFrame(loop);
}

resize();
if (freezeFrame !== null)
{
    for (let i = 0; i < freezeFrame; i++) simulateStep();
}
render();
requestAnimationFrame(loop);
