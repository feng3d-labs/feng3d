import { logic, reactive } from 'feng3d';
import {
    RenderBackend,
    getColorShaderSet,
    getPointShaderSet,
    getSegmentShaderSet,
    getStandardMaterialShaderSet,
    getMaterialGlslSource,
    setMaterialGlslSource,
    type Color4,
    type CustomGeometry,
    type Object3D,
    type View,
} from 'feng3d';

function color4(r: number, g: number, b: number, a = 1): Color4
{
    return { __type__: 'Color4', r, g, b, a };
}

function obj(name: string, pos?: number[], rot?: number[], comps?: unknown[], children?: Object3D[]): Object3D
{
    const o: Record<string, unknown> = { __type__: 'Object3D', name };
    if (pos) o.position = { x: pos[0], y: pos[1], z: pos[2] };
    if (rot) o.rotation = { x: rot[0], y: rot[1], z: rot[2] };
    if (comps) o.components = comps;
    if (children) o.children = children;
    return o as unknown as Object3D;
}

function seg(a: number[], b: number[], ca: Color4, cb?: Color4): unknown
{
    return {
        start: { x: a[0], y: a[1], z: a[2] },
        end: { x: b[0], y: b[1], z: b[2] },
        startColor: ca,
        endColor: cb ?? ca,
    };
}

function buildView(canvas: HTMLCanvasElement, includePbr: boolean, only?: string, shadow = false): View {
    const triGeometry: CustomGeometry = { __type__: 'CustomGeometry' };
    const r_tri = reactive(triGeometry) as unknown as {
        positions: number[]; normals: number[]; colors: number[]; indices: number[];
    };
    r_tri.positions = [-1.6, -0.5, 0, -0.6, -0.5, 0, -1.1, 0.5, 0];
    r_tri.normals = [0, 0, 1, 0, 0, 1, 0, 0, 1];
    r_tri.colors = [1, 0.2, 0.2, 1, 0.2, 1, 0.2, 1, 0.2, 0.4, 1, 1];
    r_tri.indices = [0, 1, 2];

    const segmentsGeometry = {
        __type__: 'SegmentGeometry',
        segments: [
            seg([-2, -1.2, 0], [2, -1.2, 0], color4(0.35, 0.68, 1, 0.95)),
            seg([-2, -1.2, 0], [-2, 1.2, 0], color4(1, 0.35, 0.35, 0.95)),
            seg([0, -1.2, 0], [0, 1.2, 0], color4(0.35, 0.92, 0.55, 0.95)),
            seg([-2, 1.2, 0], [2, 1.2, 0], color4(0.9, 0.8, 0.3, 0.8)),
        ],
    };

    const pointsGeometry = {
        __type__: 'PointGeometry',
        points: Array.from({ length: 24 }, (_, i) => ({
            position: { x: -1.8 + (i % 8) * 0.5, y: 1.45 + Math.floor(i / 8) * 0.18, z: 0 },
            color: color4(0.9, 0.75, 0.2, 1),
        })),
    };

    const children: unknown[] = [
        obj('MainCamera', [0, 0.2, 5.2], undefined, [{ __type__: 'PerspectiveCamera', fov: 45, aspect: 1.6, near: 0.05, far: 100 }]),
        obj('sun', shadow ? [-1, 3, 2] : undefined, [0.6, 0.5, 0], [{ __type__: 'DirectionalLight', intensity: 1.4, color: { __type__: 'Color3', r: 1, g: 1, b: 1 }, shadowType: shadow ? 2 : 0 }]),
        obj('tri', [0, 0, 0], undefined, [{ __type__: 'MeshRenderer', geometry: triGeometry, material: { __type__: 'ColorMaterial', uniforms: { u_diffuseInput: color4(1, 1, 1) } } }]),
        obj('litCube', [1.3, 0.2, 0], [0.35, 0.6, 0], [{
            __type__: 'MeshRenderer',
            geometry: { __type__: 'CubeGeometry' },
            material: {
                __type__: 'StandardMaterial',
                uniforms: { u_diffuse: color4(0.95, 0.55, 0.2), u_ambient: color4(1, 1, 1, 0.8), u_glossiness: 30, u_specular: color4(1, 1, 1) },
            },
        }]),
        obj('axes', [0, 0, 0], undefined, [{ __type__: 'MeshRenderer', geometry: segmentsGeometry, material: { __type__: 'SegmentMaterial' } }]),
        obj('points', [0, 0, 0], undefined, [{ __type__: 'MeshRenderer', geometry: pointsGeometry, material: { __type__: 'PointMaterial', uniforms: { u_PointSize: 6, u_color: color4(1, 1, 1) } } }]),
    ];

    if (includePbr) {
        children.push(obj('pbrCube', [-1.3, 0.2, 0], [0.2, -0.4, 0], [{
            __type__: 'MeshRenderer',
            geometry: { __type__: 'CubeGeometry' },
            material: {
                __type__: 'StandardMaterial',
                pbr: true,
                uniforms: {
                    u_diffuse: color4(0.6, 0.7, 0.85),
                    u_ambient: color4(1, 1, 1, 0.8),
                    u_metallic: 0.6,
                    u_roughness: 0.35,
                },
            },
        }]));
    }

    const filtered = only ? children.filter((c: any) => ['MainCamera', 'sun', only].includes(c?.name)) : children;

    return {
        __type__: 'View',
        canvas,
        root: {
            __type__: 'Object3D',
            name: 'root',
            components: [{ __type__: 'Scene', background: color4(0.04, 0.09, 0.15), ambientColor: color4(1, 1, 1, 0.6) }],
            children: filtered,
        } as unknown as Object3D,
    };
}

function pixelStats(buf: Uint8Array, width: number, height: number) {
    // buffer from gl.readPixels is bottom-up; stats don't care about orientation
    let nonBg = 0;
    let sumR = 0, sumG = 0, sumB = 0;
    const bg = [10, 23, 38];
    for (let i = 0; i < buf.length; i += 4) {
        const r = buf[i], g = buf[i + 1], b = buf[i + 2];
        if (Math.abs(r - bg[0]) > 4 || Math.abs(g - bg[1]) > 4 || Math.abs(b - bg[2]) > 4) nonBg++;
        sumR += r; sumG += g; sumB += b;
    }
    const n = width * height;
    return { nonBg, nonBgRatio: nonBg / n, avgR: sumR / n, avgG: sumG / n, avgB: sumB / n, pixels: Array.from(buf.slice(0, 0)) };
}

(window as any).__h = {
    shaderSets() {
        const sets = {
            color: getColorShaderSet(),
            point: getPointShaderSet(),
            segment: getSegmentShaderSet(),
            standard: getStandardMaterialShaderSet(false, false),
            standardLinear: getStandardMaterialShaderSet(true, false),
            standardPbr: getStandardMaterialShaderSet(false, true),
            standardPbrLinear: getStandardMaterialShaderSet(true, true),
        };
        const out: Record<string, any> = {};
        for (const [k, set] of Object.entries(sets)) {
            out[k] = {
                wgsl: { vertex: set.wgsl.vertex.length, fragment: set.wgsl.fragment.length },
                glsl: {
                    es3: set.glsl.es3 ? { vertex: set.glsl.es3.vertex, fragment: set.glsl.es3.fragment } : null,
                    es1: set.glsl.es1 ? { vertex: set.glsl.es1.vertex, fragment: set.glsl.es1.fragment } : null,
                },
                errors: set.errors,
                layout: set.layout,
            };
        }
        return out;
    },

    compileCheck(version: 'webgl2' | 'webgl') {
        const sets = this.shaderSets();
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext(version) as WebGLRenderingContext | WebGL2RenderingContext;
        if (!gl) return { supported: false, results: {} };
        const results: Record<string, any> = {};
        for (const [name, set] of Object.entries(sets) as [string, any][]) {
            const glsl = version === 'webgl2' ? set.glsl.es3 : set.glsl.es1;
            if (!glsl) { results[name] = { skipped: true, errors: set.errors }; continue; }
            const compile = (type: number, src: string) => {
                const sh = gl.createShader(type)!;
                gl.shaderSource(sh, src);
                gl.compileShader(sh);
                const ok = gl.getShaderParameter(sh, gl.COMPILE_STATUS);
                const log = gl.getShaderInfoLog(sh) || '';
                return { ok, log, sh };
            };
            const v = compile(gl.VERTEX_SHADER, glsl.vertex);
            const f = compile(gl.FRAGMENT_SHADER, glsl.fragment);
            let link = null;
            if (v.ok && f.ok) {
                const p = gl.createProgram()!;
                gl.attachShader(p, v.sh); gl.attachShader(p, f.sh); gl.linkProgram(p);
                link = { ok: gl.getProgramParameter(p, gl.LINK_STATUS), log: gl.getProgramInfoLog(p) || '' };
            }
            results[name] = { vOk: v.ok, vLog: v.log, fOk: f.ok, fLog: f.log, link };
        }
        return { supported: true, results };
    },

    async render(opts: { backend: 'webgl' | 'webgpu'; webglVersion?: 'auto' | 1 | 2; glslSource?: 'tsl' | 'legacy'; includePbr?: boolean; shadow?: boolean; only?: string; width?: number; height?: number; traceGl?: boolean }) {
        // 缺省不覆盖（走默认 legacy），仅显式 tsl/legacy 时设置
        setMaterialGlslSource(opts.glslSource === 'tsl' || opts.glslSource === 'legacy' ? opts.glslSource : undefined);
        const effectiveGlslSource = getMaterialGlslSource();
        const width = opts.width ?? 256, height = opts.height ?? 256;
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        canvas.style.width = `${width}px`; canvas.style.height = `${height}px`;
        canvas.id = 'render-canvas';
        document.body.appendChild(canvas);
        const view = buildView(canvas, opts.includePbr === true, opts.only, opts.shadow === true);
        const backend = new RenderBackend({
            view,
            canvas,
            preference: opts.backend,
            webglVersion: opts.webglVersion ?? 'auto',
            preserveDrawingBuffer: true,
        });
        const errors: string[] = [];
        const warnings: string[] = [];
        const glTrace: string[] = [];
        const origError = console.error;
        const origWarn = console.warn;
        console.error = (...args: any[]) => { errors.push(args.map(String).join(' ')); origError(...args); };
        console.warn = (...args: any[]) => { warnings.push(args.map(String).join(' ')); origWarn(...args); };
        try {
            await backend.init();
            if (opts.traceGl && opts.backend === 'webgl') {
                const gl: any = backend.webgl!.gl;
                const proto = Object.getPrototypeOf(gl);
                for (const name of Object.getOwnPropertyNames(proto)) {
                    if (name === 'getError' || name === 'isContextLost') continue;
                    const desc = Object.getOwnPropertyDescriptor(proto, name);
                    if (!desc || typeof desc.value !== 'function') continue;
                    const orig = desc.value;
                    gl[name] = function (...args: any[]) {
                        const r = orig.apply(this, args);
                        const e = this.getError();
                        if (e !== 0) glTrace.push(`${name}(${args.map((a: any) => typeof a === 'number' ? a : typeof a === 'string' ? JSON.stringify(a) : Array.isArray(a) ? '[' + a.length + ']' : typeof a).join(',')}) -> ${e}`);
                        else if (name.startsWith('draw') || name === 'bindFramebuffer' || name === 'viewport' || name === 'framebufferTexture2D') glTrace.push(`${name}(${args.map((a: any) => typeof a === 'number' ? a : typeof a === 'string' ? JSON.stringify(a) : a && typeof a === 'object' ? (a.constructor?.name || 'obj') : typeof a).join(',')})`);
                        return r;
                    };
                }
            }
            const viewLogic = logic(view) as unknown as { submit: unknown };
            backend.submit(viewLogic.submit);
            // second frame for safety
            backend.submit(viewLogic.submit);
            let pixels: Uint8Array | null = null;
            let glErrors: number[] = [];
            if (opts.backend === 'webgl') {
                const gl = backend.webgl!.gl;
                pixels = new Uint8Array(width * height * 4);
                gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
                gl.finish();
                let e = gl.getError();
                while (e !== gl.NO_ERROR && glErrors.length < 10) { glErrors.push(e); e = gl.getError(); }
            } else {
                await (backend.webgpu as any).device?.queue?.onSubmittedWorkDone?.();
            }
            await new Promise(r => requestAnimationFrame(() => r(null)));
            const dataUrl = canvas.toDataURL('image/png');
            const capability = backend.status.capabilities;
            return {
                ok: true,
                backend: backend.backend,
                webglVersion: backend.status.webglVersion,
                glslSource: effectiveGlslSource,
                capabilities: capability,
                errors: errors.slice(0, 20),
                warnings: warnings.slice(0, 20),
                glErrors,
                glTrace: glTrace.slice(0, 40),
                stats: pixels ? pixelStats(pixels, width, height) : null,
                dataUrl,
                status: { backend: backend.status.backend, fallbackReason: backend.status.fallbackReason, lastError: backend.status.lastError },
            };
        } catch (e) {
            return { ok: false, error: String((e as Error)?.stack ?? e).replace(/http:\/\/127\.0\.0\.1:\d+\//g, ''), errors, warnings, glslSource: effectiveGlslSource };
        } finally {
            console.error = origError;
            console.warn = origWarn;
            try { backend.destroy(); } catch (_) { /* ignore */ }
            canvas.remove();
        }
    },
};
