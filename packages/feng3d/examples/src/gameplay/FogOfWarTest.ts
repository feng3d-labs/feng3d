import { createFogOfWar } from '@feng3d/addons';
import type { FogOfWar } from '@feng3d/addons';

/**
 * 战争迷雾示例（阶段 1 核心验收页）。
 *
 * 纯 2D canvas 演示，不依赖 WebGPU：
 * - 41×29 的网格地图与若干墙块；
 * - 阵营 0 两个观察者、阵营 1 一个观察者，沿确定性轨迹移动；
 * - `@feng3d/addons` 的 FogOfWar 每帧输出三态颜色数组，本页直接把它画成覆盖在
 *   地形上的迷雾图层（黑 = 未探索、灰 = 已探索不可见、亮 = 当前可见）；
 * - 按 1 / 2 切换显示阵营，空格暂停。
 *
 * URL 参数（便于截图 / 验收）：
 * - `?frame=180` 定格在第 180 帧，输出确定画面；
 * - `?fog=0` 关闭迷雾图层，只看地形（before / after 对照）。
 */

const MAP_WIDTH = 41;
const MAP_HEIGHT = 29;

interface WallRect
{
    readonly x0: number;
    readonly y0: number;
    readonly x1: number;
    readonly y1: number;
}

/** 墙块（闭区间矩形）。 */
const WALL_RECTS: readonly WallRect[] = [
    { x0: 12, y0: 0, x1: 13, y1: 10 },
    { x0: 12, y0: 18, x1: 13, y1: 28 },
    { x0: 26, y0: 0, x1: 27, y1: 8 },
    { x0: 26, y0: 20, x1: 27, y1: 28 },
    { x0: 4, y0: 14, x1: 10, y1: 14 },
    { x0: 16, y0: 4, x1: 22, y1: 4 },
    { x0: 16, y0: 24, x1: 22, y1: 24 },
    { x0: 31, y0: 12, x1: 38, y1: 12 },
    { x0: 17, y0: 10, x1: 17, y1: 18 },
    { x0: 33, y0: 18, x1: 33, y1: 24 },
];

function isWall(x: number, y: number): boolean
{
    for (const rect of WALL_RECTS)
    {
        if (x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1) return true;
    }

    return false;
}

interface Patrol
{
    readonly teamId: number;
    readonly radius: number;
    readonly centerX: number;
    readonly centerY: number;
    readonly ampX: number;
    readonly ampY: number;
    readonly speedX: number;
    readonly speedY: number;
    readonly phase: number;
}

/** 确定性巡逻参数：位置只由帧号决定，便于定格截图。 */
const PATROLS: readonly Patrol[] = [
    { teamId: 0, radius: 7, centerX: 6, centerY: 8, ampX: 3, ampY: 3, speedX: 0.7, speedY: 0.9, phase: 0 },
    { teamId: 0, radius: 9, centerX: 19, centerY: 15, ampX: 4, ampY: 6, speedX: 0.5, speedY: 0.6, phase: 1.4 },
    { teamId: 1, radius: 8, centerX: 34, centerY: 17, ampX: 3, ampY: 6, speedX: 0.8, speedY: 0.45, phase: 2.2 },
];

interface ObserverPose
{
    readonly teamId: number;
    readonly radius: number;
    x: number;
    y: number;
}

const poses: ObserverPose[] = PATROLS.map((patrol) => ({
    teamId: patrol.teamId,
    radius: patrol.radius,
    x: patrol.centerX,
    y: patrol.centerY,
}));

const params = new URLSearchParams(window.location.search);
const freezeFrame = params.has('frame') ? Math.max(0, Math.floor(Number(params.get('frame')))) : null;
const fogEnabled = params.get('fog') !== '0';

const canvas = document.getElementById('fog') as HTMLCanvasElement;
const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
const hudMeta = document.getElementById('meta') as HTMLDivElement;

/** 迷雾以带 alpha 的黑色覆盖在地形上：未探索接近全黑、已探索半透明、可见完全透明。 */
const fog: FogOfWar = createFogOfWar({
    width: MAP_WIDTH,
    height: MAP_HEIGHT,
    opaque: isWall,
    colors: {
        unexplored: { r: 3, g: 6, b: 13, a: 248 },
        explored: { r: 10, g: 14, b: 22, a: 156 },
        visible: { r: 0, g: 0, b: 0, a: 0 },
    },
});

const observerIds = PATROLS.map((patrol) => fog.addObserver({
    teamId: patrol.teamId,
    x: patrol.centerX,
    y: patrol.centerY,
    radius: patrol.radius,
}));

// 地形图层（整张地图一次性画好，之后每帧只叠加迷雾）。
const terrainCanvas = document.createElement('canvas');
terrainCanvas.width = MAP_WIDTH;
terrainCanvas.height = MAP_HEIGHT;
const terrainCtx = terrainCanvas.getContext('2d') as CanvasRenderingContext2D;

for (let y = 0; y < MAP_HEIGHT; y++)
{
    for (let x = 0; x < MAP_WIDTH; x++)
    {
        if (isWall(x, y))
        {
            terrainCtx.fillStyle = '#6b5335';
        }
        else
        {
            // 轻微的棋盘格，便于在「可见」区域看清格子。
            terrainCtx.fillStyle = (x + y) % 2 === 0 ? '#d8c9a3' : '#d0c096';
        }
        terrainCtx.fillRect(x, y, 1, 1);
    }
}

// 迷雾图层：宽度/高度 = 地图格数，每格 1 像素的 RGBA。
const fogCanvas = document.createElement('canvas');
fogCanvas.width = MAP_WIDTH;
fogCanvas.height = MAP_HEIGHT;
const fogCtx = fogCanvas.getContext('2d') as CanvasRenderingContext2D;

let displayTeam = 0;
let frame = freezeFrame ?? 0;
let paused = freezeFrame !== null;

// 视图布局
let viewWidth = 0;
let viewHeight = 0;
let cellSize = 1;
let originX = 0;
let originY = 0;

function resize()
{
    const dpr = window.devicePixelRatio || 1;
    viewWidth = window.innerWidth;
    viewHeight = window.innerHeight;
    canvas.width = Math.floor(viewWidth * dpr);
    canvas.height = Math.floor(viewHeight * dpr);
    canvas.style.width = `${viewWidth}px`;
    canvas.style.height = `${viewHeight}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    cellSize = Math.max(1, Math.floor(Math.min((viewWidth - 32) / MAP_WIDTH, (viewHeight - 32) / MAP_HEIGHT)));
    originX = Math.floor((viewWidth - MAP_WIDTH * cellSize) / 2);
    originY = Math.floor((viewHeight - MAP_HEIGHT * cellSize) / 2);
}

function updatePoses(currentFrame: number)
{
    const t = currentFrame / 60;
    PATROLS.forEach((patrol, i) =>
    {
        const pose = poses[i];
        pose.x = clamp(Math.round(patrol.centerX + patrol.ampX * Math.sin(t * patrol.speedX + patrol.phase)), 1, MAP_WIDTH - 2);
        pose.y = clamp(Math.round(patrol.centerY + patrol.ampY * Math.cos(t * patrol.speedY + patrol.phase)), 1, MAP_HEIGHT - 2);
        fog.updateObserver(observerIds[i], { x: pose.x, y: pose.y });
    });
    fog.update();
}

function clamp(value: number, min: number, max: number)
{
    return Math.min(max, Math.max(min, value));
}

function drawGrid()
{
    ctx.strokeStyle = 'rgba(40, 30, 12, 0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= MAP_WIDTH; x++)
    {
        const px = originX + x * cellSize + 0.5;
        ctx.moveTo(px, originY);
        ctx.lineTo(px, originY + MAP_HEIGHT * cellSize);
    }
    for (let y = 0; y <= MAP_HEIGHT; y++)
    {
        const py = originY + y * cellSize + 0.5;
        ctx.moveTo(originX, py);
        ctx.lineTo(originX + MAP_WIDTH * cellSize, py);
    }
    ctx.stroke();
}

function drawObservers()
{
    poses.forEach((pose) =>
    {
        const own = pose.teamId === displayTeam;
        if (!own && !fog.isVisible(pose.x, pose.y, displayTeam)) return;

        const cx = originX + (pose.x + 0.5) * cellSize;
        const cy = originY + (pose.y + 0.5) * cellSize;
        const color = pose.teamId === 0 ? '#4aa3ff' : '#ff5a5a';

        // 视野半径提示环。
        ctx.beginPath();
        ctx.arc(cx, cy, (pose.radius + 0.5) * cellSize, 0, Math.PI * 2);
        ctx.strokeStyle = pose.teamId === 0 ? 'rgba(74, 163, 255, 0.28)' : 'rgba(255, 90, 90, 0.28)';
        ctx.lineWidth = Math.max(1, cellSize * 0.12);
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(3, cellSize * 0.34), 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.lineWidth = Math.max(1, cellSize * 0.08);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.stroke();
    });
}

function drawHud()
{
    const visibleMask = fog.getVisibleMask(displayTeam);
    const exploredMask = fog.getExploredMask(displayTeam);
    let visibleCount = 0;
    let exploredCount = 0;
    for (let i = 0; i < visibleMask.length; i++)
    {
        if (visibleMask[i] === 1) visibleCount++;
        if (exploredMask[i] === 1) exploredCount++;
    }
    const mode = fogEnabled ? '战争迷雾' : '地形（无雾）';
    hudMeta.textContent = `显示阵营 ${displayTeam} · 帧 ${frame} · ${mode}\n可见 ${visibleCount} · 已探索 ${exploredCount} / ${MAP_WIDTH * MAP_HEIGHT}`;
    hudMeta.style.whiteSpace = 'pre-line';
}

function render()
{
    updatePoses(frame);

    ctx.clearRect(0, 0, viewWidth, viewHeight);
    ctx.fillStyle = '#0a0c12';
    ctx.fillRect(0, 0, viewWidth, viewHeight);

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(terrainCanvas, originX, originY, MAP_WIDTH * cellSize, MAP_HEIGHT * cellSize);
    drawGrid();

    if (fogEnabled)
    {
        // DOM ImageData 要求 ArrayBuffer，而公共 API 的默认 TypedArray 泛型是 ArrayBufferLike；在边界复制到确定缓冲区。
        const colorData: Uint8ClampedArray<ArrayBuffer> = new Uint8ClampedArray(fog.getColorData(displayTeam));
        const imageData = new ImageData(colorData, MAP_WIDTH, MAP_HEIGHT);
        fogCtx.putImageData(imageData, 0, 0);
        ctx.drawImage(fogCanvas, originX, originY, MAP_WIDTH * cellSize, MAP_HEIGHT * cellSize);
    }

    drawObservers();
    drawHud();
}

window.addEventListener('resize', () =>
{
    resize();
    render();
});

window.addEventListener('keydown', (event) =>
{
    if (event.key === '1' || event.key === '2')
    {
        displayTeam = Number(event.key) - 1;
        render();
    }
    else if (event.key === ' ')
    {
        paused = !paused;
        event.preventDefault();
    }
});

function loop()
{
    if (!paused) frame++;
    render();
    requestAnimationFrame(loop);
}

resize();
// 定格模式先把 0..frame 的观察者轨迹过一遍，让历史探索（灰）真正积累出来：
// 只计算单帧时「已探索」与「当前可见」完全重合，看不到探索记忆。
if (freezeFrame !== null)
{
    for (let f = 0; f <= freezeFrame; f++) updatePoses(f);
}
render();
if (freezeFrame === null) requestAnimationFrame(loop);
