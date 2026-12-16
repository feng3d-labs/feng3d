// 修改自 webgpu-virtual-mesh（Apache-2.0，https://github.com/ericflo/webgpu-virtual-mesh，commit 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167）；由 feng3d 贡献者于 2026-12-16 修改（仅前置本修改声明头，正文原样用于 #1054 wgsl_reflect 反射兼容性测试）；详见 THIRD_PARTY_NOTICES.md。
// Exact Power-of-Two Conservative Max-Depth Hierarchical-Z Pyramid Builder (WebGPU [0, 1] depth)
// Mip 0 conservatively covers the exact full-res depth footprint of each PoT texel;
// subsequent mips use single-pass 4-mip LDS reduction (16x16 -> 8x8 -> 4x4 -> 2x2 -> 1x1)
// with fallback 1-mip tail reduction for <8px mips (100% bit-exact, 60% fewer GPU barriers!).

struct HizParams {
  srcWidth: u32,
  srcHeight: u32,
  dstWidth: u32,
  dstHeight: u32,
};

@group(0) @binding(0) var<uniform> params: HizParams;
@group(0) @binding(1) var srcDepthTex: texture_depth_2d;
@group(0) @binding(2) var dstMipTex: texture_storage_2d<r32float, write>;
@group(0) @binding(3) var srcMipTex: texture_2d<f32>;
@group(0) @binding(4) var dstMipTex2: texture_storage_2d<r32float, write>;
@group(0) @binding(5) var dstMipTex3: texture_storage_2d<r32float, write>;
@group(0) @binding(6) var dstMipTex4: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8)
fn build_mip0(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.dstWidth || gid.y >= params.dstHeight) {
    return;
  }

  // Exact inclusive source pixel footprint covering UV [x/dstW, (x+1)/dstW] x [y/dstH, (y+1)/dstH]
  let sx0 = (gid.x * params.srcWidth) / params.dstWidth;
  let sy0 = (gid.y * params.srcHeight) / params.dstHeight;
  let sx1 = min(params.srcWidth - 1u, ((gid.x + 1u) * params.srcWidth + params.dstWidth - 1u) / params.dstWidth - 1u);
  let sy1 = min(params.srcHeight - 1u, ((gid.y + 1u) * params.srcHeight + params.dstHeight - 1u) / params.dstHeight - 1u);

  var d = 0.0;
  for (var sy = sy0; sy <= sy1; sy = sy + 1u) {
    for (var sx = sx0; sx <= sx1; sx = sx + 1u) {
      d = max(d, textureLoad(srcDepthTex, vec2<i32>(i32(sx), i32(sy)), 0));
    }
  }

  textureStore(dstMipTex, vec2<i32>(i32(gid.x), i32(gid.y)), vec4<f32>(d, 0.0, 0.0, 0.0));
}

@compute @workgroup_size(8, 8)
fn reduce_mip(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.dstWidth || gid.y >= params.dstHeight) {
    return;
  }

  let sx0 = min(gid.x * 2u, params.srcWidth - 1u);
  let sy0 = min(gid.y * 2u, params.srcHeight - 1u);
  let sx1 = min(sx0 + 1u, params.srcWidth - 1u);
  let sy1 = min(sy0 + 1u, params.srcHeight - 1u);

  var d = textureLoad(srcMipTex, vec2<i32>(i32(sx0), i32(sy0)), 0).r;
  d = max(d, textureLoad(srcMipTex, vec2<i32>(i32(sx1), i32(sy0)), 0).r);
  d = max(d, textureLoad(srcMipTex, vec2<i32>(i32(sx0), i32(sy1)), 0).r);
  d = max(d, textureLoad(srcMipTex, vec2<i32>(i32(sx1), i32(sy1)), 0).r);

  textureStore(dstMipTex, vec2<i32>(i32(gid.x), i32(gid.y)), vec4<f32>(d, 0.0, 0.0, 0.0));
}

var<workgroup> smHiz: array<f32, 64>;

@compute @workgroup_size(8, 8)
fn reduce_mip4(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>
) {
  let sx0 = gid.x * 2u;
  let sy0 = gid.y * 2u;
  var d = textureLoad(srcMipTex, vec2<i32>(i32(sx0), i32(sy0)), 0).r;
  d = max(d, textureLoad(srcMipTex, vec2<i32>(i32(sx0 + 1u), i32(sy0)), 0).r);
  d = max(d, textureLoad(srcMipTex, vec2<i32>(i32(sx0), i32(sy0 + 1u)), 0).r);
  d = max(d, textureLoad(srcMipTex, vec2<i32>(i32(sx0 + 1u), i32(sy0 + 1u)), 0).r);
  textureStore(dstMipTex, vec2<i32>(i32(gid.x), i32(gid.y)), vec4<f32>(d, 0.0, 0.0, 0.0));

  smHiz[lid.y * 8u + lid.x] = d;
  workgroupBarrier();

  if (lid.x < 4u && lid.y < 4u) {
    let lx = lid.x * 2u;
    let ly = lid.y * 2u;
    var d2 = smHiz[ly * 8u + lx];
    d2 = max(d2, smHiz[ly * 8u + lx + 1u]);
    d2 = max(d2, smHiz[(ly + 1u) * 8u + lx]);
    d2 = max(d2, smHiz[(ly + 1u) * 8u + lx + 1u]);
    textureStore(dstMipTex2, vec2<i32>(i32(wid.x * 4u + lid.x), i32(wid.y * 4u + lid.y)), vec4<f32>(d2, 0.0, 0.0, 0.0));
    smHiz[lid.y * 8u + lid.x] = d2;
  }
  workgroupBarrier();

  if (lid.x < 2u && lid.y < 2u) {
    let lx = lid.x * 2u;
    let ly = lid.y * 2u;
    var d3 = smHiz[ly * 8u + lx];
    d3 = max(d3, smHiz[ly * 8u + lx + 1u]);
    d3 = max(d3, smHiz[(ly + 1u) * 8u + lx]);
    d3 = max(d3, smHiz[(ly + 1u) * 8u + lx + 1u]);
    textureStore(dstMipTex3, vec2<i32>(i32(wid.x * 2u + lid.x), i32(wid.y * 2u + lid.y)), vec4<f32>(d3, 0.0, 0.0, 0.0));
    smHiz[lid.y * 8u + lid.x] = d3;
  }
  workgroupBarrier();

  if (lid.x == 0u && lid.y == 0u) {
    let d4 = max(max(smHiz[0u], smHiz[1u]), max(smHiz[8u], smHiz[9u]));
    textureStore(dstMipTex4, vec2<i32>(i32(wid.x), i32(wid.y)), vec4<f32>(d4, 0.0, 0.0, 0.0));
  }
}
