// 修改自 webgpu-virtual-mesh（Apache-2.0，https://github.com/ericflo/webgpu-virtual-mesh，commit 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167）；由 feng3d 贡献者于 2026-12-16 修改（仅前置本修改声明头，正文原样用于 #1054 wgsl_reflect 反射兼容性测试）；详见 THIRD_PARTY_NOTICES.md。
// GPU-Driven Two-Phase Cluster DAG Culling, Per-Group Watertight Residency Cut,
// Conservative PoT Hi-Z Occlusion Culling, Post-Cull LRU Tracking & 4-Bucket Indirect Compaction
// Uses 8 storage buffers total (100% portable within universal WebGPU 1.0 Core limit of 8).

const PAGE_NOT_RESIDENT: u32 = 0xFFFFFFFFu;
const INVALID_GROUP: u32 = 0xFFFFFFFFu;

struct Uniforms {
  viewProj: mat4x4<f32>,
  cullView: mat4x4<f32>,
  cullProj: mat4x4<f32>,
  prevCullView: mat4x4<f32>,
  prevCullProj: mat4x4<f32>,
  frustumPlanes: array<vec4<f32>, 6>,
  camPosAndProjScale: vec4<f32>,         // xyz = render camPos, w = projScale
  cullCamPosAndThresh: vec4<f32>,        // xyz = cull/LOD camPos, w = errorThresholdPx
  aabbMinAndPageStride: vec4<f32>,       // xyz = aabbMin, w = bitcast<f32>(pageStrideWords)
  aabbExtentAndTotalClusters: vec4<f32>, // xyz = aabbExtent, w = bitcast<f32>(totalClusters)
  params0: vec4<u32>,                    // x = frameIndex, y = visMode, z = flags, w = maxVisibleClusters
  params1: vec4<f32>,                    // x = timeSec, y = nearPlane, z = viewportW, w = viewportH
  hizInfo: vec4<u32>,                    // x = hizW0, y = hizH0, z = maxMip, w = groupBitsWordOffset
  bucketOffsets: vec4<u32>,              // 4-bucket offsets into visibleClusters (<=48, <=84, <=112, <=128 tris)
  bucketCaps: vec4<u32>,                 // 4-bucket capacities
};

// Flags in params0.z:
//   bit 0 (1):  enableFrustumCulling
//   bit 1 (2):  enableBackfaceCulling
//   bit 2 (4):  referenceMode (full-fidelity LOD 0)
//   bit 3 (8):  enablePrefetchFrustum
//   bit 4 (16): enableOcclusionCulling (Two-Phase Hi-Z)
//   bit 5 (32): prevHizValid (previous-frame Hi-Z ready)
//   bit 6 (64): hasBypassGroups (2-bit groupForceRefine active)
//   bit 7 (128): skipPhase2 (stationary-steady exact Hi-Z: count occluded directly without spilling candidates)

// Pre-cached 24B VisibleCluster: eliminates clusters[] & 3x pagePool header fetches in vertex shader!
struct VisibleCluster {
  dataBaseWord: u32,
  h0: u32,
  h1: u32,
  h2: u32,
  triLodPage: u32, // bits 0..7: triCount, bits 8..15: lodLevel, bits 16..31: pageId
  clusterId: u32,
};

struct OccludedCandidate {
  clusterId: u32,
  pageSlot: u32,
  isFallback: u32,
  ownErrBits: u32,
};

struct DrawIndirectArgs {
  vertexCount: u32,
  instanceCount: atomic<u32>,
  firstVertex: u32,
  firstInstance: u32,
};

// 176-byte packed ControlBlock:
//    0.. 63: Phase 1 4-bucket DrawIndirectArgs (<=48, <=84, <=112, <=128 tris)
//   64..127: Phase 2 4-bucket DrawIndirectArgs
//  128..143: Phase 2 DispatchIndirectArgs + occludedCount
//  144..175: FrameStats (32 bytes)
struct ControlBlock {
  p1Indirect: array<DrawIndirectArgs, 4>,
  p2Indirect: array<DrawIndirectArgs, 4>,

  p2WorkgroupX: u32,
  p2WorkgroupY: u32,
  p2WorkgroupZ: u32,
  occludedCount: atomic<u32>,

  visibleClusters: atomic<u32>,
  visibleTriangles: atomic<u32>,
  frustumCulled: atomic<u32>,
  backfaceCulled: atomic<u32>,
  fallbackClusters: atomic<u32>,
  requestedGroups: atomic<u32>,
  occludedCulled: atomic<u32>,
  phase2Rescued: atomic<u32>,
};

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
// Hot/Cold split ClusterMeta inside ONE storage buffer:
//   Hot  [0 .. totalClusters * 6): 24B/cluster (parentSphere.xyzw, parentError, lodAndGroup)
//   Cold [totalClusters * 6 ..):   56B/cluster (cullSphere, ownSphere, ownError, cone, page, child, dataOff, counts)
@group(0) @binding(1) var<storage, read> clustersRaw: array<u32>;
@group(0) @binding(2) var<storage, read> pageTable: array<u32>;
@group(0) @binding(3) var<storage, read_write> visibleClusters: array<VisibleCluster>;
@group(0) @binding(4) var<storage, read_write> ctrl: ControlBlock;
@group(0) @binding(5) var<storage, read_write> groupRequests: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> pageLastUsed: array<u32>;
@group(0) @binding(7) var<storage, read_write> occludedCandidates: array<OccludedCandidate>;
@group(0) @binding(8) var<storage, read> pagePool: array<u32>;

@group(1) @binding(0) var hizTex: texture_2d<f32>;

fn getGroupState(gid: u32) -> u32 {
  let base = uniforms.hizInfo.w;
  let w = pageTable[base + (gid >> 4u)];
  return (w >> ((gid & 15u) * 2u)) & 3u;
}

fn isGroupReady(gid: u32) -> bool {
  return (getGroupState(gid) & 1u) != 0u;
}

fn isForceRefine(gid: u32) -> bool {
  return (getGroupState(gid) & 2u) != 0u;
}

fn projectError(worldErr: f32, sphere: vec4<f32>, camPos: vec3<f32>, projScale: f32) -> f32 {
  if (worldErr < 0.0) {
    return 0.0;
  }
  if (worldErr > 1e20) {
    return 1e20;
  }
  let dist = max(length(sphere.xyz - camPos) - sphere.w, 0.02);
  return (worldErr * projScale) / dist;
}

fn sphereInFrustum(sphere: vec4<f32>, radiusScale: f32) -> bool {
  let r = sphere.w * radiusScale;
  for (var i = 0u; i < 6u; i = i + 1u) {
    let p = uniforms.frustumPlanes[i];
    if (dot(p.xyz, sphere.xyz) + p.w < -r) {
      return false;
    }
  }
  return true;
}

fn unpackSnorm8(b: u32) -> f32 {
  let s = bitcast<i32>(b << 24u) >> 24u;
  return f32(s) / 127.0;
}

fn isBackfaceCulled(cullSphere: vec4<f32>, conePacked: u32, camPos: vec3<f32>) -> bool {
  let cutoff = unpackSnorm8((conePacked >> 24u) & 0xFFu);
  if (cutoff >= 0.99) {
    return false;
  }
  let rawAxis = vec3<f32>(
    unpackSnorm8(conePacked & 0xFFu),
    unpackSnorm8((conePacked >> 8u) & 0xFFu),
    unpackSnorm8((conePacked >> 16u) & 0xFFu)
  );
  let toCenter = cullSphere.xyz - camPos;
  let cRaw = dot(toCenter, rawAxis);
  if (cRaw <= 0.0) {
    return false;
  }
  // Exact spherical cone-vs-sphere backface test: min_{n in cone, p in B(C,R)} (p - E).n > 0
  // <=> D*cos(phi + theta) > R <=> c*cos(theta) - s*sin(theta) > R
  let c = cRaw * inverseSqrt(dot(rawAxis, rawAxis));
  let s = sqrt(max(0.0, dot(toCenter, toCenter) - c * c));
  let cosT = sqrt(max(0.0, 1.0 - cutoff * cutoff));
  return (c * cosT - s * cutoff) > cullSphere.w;
}

fn isOccludedByHiZ(sphere: vec4<f32>, viewMat: mat4x4<f32>, projMat: mat4x4<f32>) -> bool {
  let hizW0 = uniforms.hizInfo.x;
  let hizH0 = uniforms.hizInfo.y;
  let maxMip = uniforms.hizInfo.z;
  if (hizW0 == 0u || hizH0 == 0u) {
    return false;
  }

  let viewC = (viewMat * vec4<f32>(sphere.xyz, 1.0)).xyz;
  let r = sphere.w;
  let z = -viewC.z;
  let nearP = uniforms.params1.y;
  if (z - r <= nearP + 0.01) {
    return false;
  }

  let p00 = projMat[0][0];
  let p11 = projMat[1][1];

  let cx = viewC.x;
  let lx2 = cx * cx + z * z;
  var minNdcX = -1.0;
  var maxNdcX = 1.0;
  if (lx2 > r * r) {
    let invL = inverseSqrt(lx2);
    let ux = cx * invL;
    let uz = z * invL;
    let sinA = r * invL;
    let cosA = sqrt(max(0.0, 1.0 - sinA * sinA));
    let leftX = ux * cosA - uz * sinA;
    let leftZ = uz * cosA + ux * sinA;
    let rightX = ux * cosA + uz * sinA;
    let rightZ = uz * cosA - ux * sinA;
    if (leftZ > 1e-4) {
      minNdcX = p00 * (leftX / leftZ);
    }
    if (rightZ > 1e-4) {
      maxNdcX = p00 * (rightX / rightZ);
    }
  }

  let cy = viewC.y;
  let ly2 = cy * cy + z * z;
  var minNdcY = -1.0;
  var maxNdcY = 1.0;
  if (ly2 > r * r) {
    let invL = inverseSqrt(ly2);
    let uy = cy * invL;
    let uz = z * invL;
    let sinA = r * invL;
    let cosA = sqrt(max(0.0, 1.0 - sinA * sinA));
    let botY = uy * cosA - uz * sinA;
    let botZ = uz * cosA + uy * sinA;
    let topY = uy * cosA + uz * sinA;
    let topZ = uz * cosA - uy * sinA;
    if (botZ > 1e-4) {
      minNdcY = p11 * (botY / botZ);
    }
    if (topZ > 1e-4) {
      maxNdcY = p11 * (topY / topZ);
    }
  }

  let uvMinX = clamp(minNdcX * 0.5 + 0.5, 0.0, 1.0);
  let uvMaxX = clamp(maxNdcX * 0.5 + 0.5, 0.0, 1.0);
  let uvMinY = clamp(0.5 - maxNdcY * 0.5, 0.0, 1.0);
  let uvMaxY = clamp(0.5 - minNdcY * 0.5, 0.0, 1.0);
  if (uvMaxX <= uvMinX || uvMaxY <= uvMinY) {
    return false;
  }

  let zNearSphere = z - r;
  let clipZ = projMat[2][2] * (-zNearSphere) + projMat[3][2];
  let ndcZMin = clipZ / zNearSphere;

  let rectW = (uvMaxX - uvMinX) * f32(hizW0);
  let rectH = (uvMaxY - uvMinY) * f32(hizH0);
  // ceil(log2(R/3)) guarantees (x1-x0) <= 3 and (y1-y0) <= 3; skip log2 SFU when <= 3px!
  let maxRect = max(rectW, rectH);
  var mip = 0u;
  if (maxRect > 3.0) {
    mip = u32(clamp(ceil(log2(maxRect * (1.0 / 3.0))), 1.0, f32(maxMip)));
  }

  let mipW = max(1u, hizW0 >> mip);
  let mipH = max(1u, hizH0 >> mip);
  let x0 = min(u32(floor(uvMinX * f32(mipW))), mipW - 1u);
  let x1 = min(u32(floor(uvMaxX * f32(mipW))), mipW - 1u);
  let y0 = min(u32(floor(uvMinY * f32(mipH))), mipH - 1u);
  let y1 = min(u32(floor(uvMaxY * f32(mipH))), mipH - 1u);

  // Monotone 1-tap early-out + parallel 3-corner + bounded <=4x4 interior verification!
  let mipI = i32(mip);
  let d00 = textureLoad(hizTex, vec2<i32>(i32(x0), i32(y0)), mipI).r;
  if (ndcZMin <= (d00 + 0.00003)) {
    return false;
  }
  if (x0 != x1 || y0 != y1) {
    let d10 = textureLoad(hizTex, vec2<i32>(i32(x1), i32(y0)), mipI).r;
    let d01 = textureLoad(hizTex, vec2<i32>(i32(x0), i32(y1)), mipI).r;
    let d11 = textureLoad(hizTex, vec2<i32>(i32(x1), i32(y1)), mipI).r;
    let maxCornerDepth = max(max(d10, d01), d11);
    if (ndcZMin <= (maxCornerDepth + 0.00003)) {
      return false;
    }
    if ((x1 - x0) > 1u || (y1 - y0) > 1u) {
      for (var y = y0; y <= y1; y = y + 1u) {
        for (var x = x0; x <= x1; x = x + 1u) {
          if ((x == x0 || x == x1) && (y == y0 || y == y1)) { continue; }
          let d = textureLoad(hizTex, vec2<i32>(i32(x), i32(y)), mipI).r;
          if (ndcZMin <= (d + 0.00003)) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

// Pure screen-space pixel error priority (no LOD inversion so foreground LOD 0 always beats distant LOD 1!)
fn packStreamPriority(errPx: f32) -> u32 {
  return u32(clamp(errPx * 1024.0, 1.0, 268435455.0));
}

fn bucketForTriCount(triCnt: u32) -> u32 {
  return select(select(select(3u, 2u, triCnt <= 112u), 1u, triCnt <= 84u), 0u, triCnt <= 48u);
}

fn writeVisibleEntry(
  isPhase2: bool,
  cid: u32,
  slot: u32,
  clusterDataOff: u32,
  triCnt: u32,
  ownLod: u32,
  pageId: u32,
  isFallback: bool
) {
  let b = bucketForTriCount(triCnt);
  let bOff = uniforms.bucketOffsets[b];
  let bCap = uniforms.bucketCaps[b];
  var localIdx: u32;
  if (isPhase2) {
    localIdx = atomicAdd(&ctrl.p2Indirect[b].instanceCount, 1u);
  } else {
    localIdx = atomicAdd(&ctrl.p1Indirect[b].instanceCount, 1u);
  }
  if (localIdx < bCap) {
    let pageStrideWords = bitcast<u32>(uniforms.aabbMinAndPageStride.w);
    let clusterBaseWord = slot * pageStrideWords + clusterDataOff;
    let h0 = pagePool[clusterBaseWord + 0u];
    let h1 = pagePool[clusterBaseWord + 1u];
    let h2 = pagePool[clusterBaseWord + 2u];
    let triLodPage = (triCnt & 0xFFu) | ((ownLod & 0xFFu) << 8u) | ((pageId & 0xFFFFu) << 16u);
    visibleClusters[bOff + localIdx] = VisibleCluster(
      clusterBaseWord + 3u,
      h0,
      h1,
      h2,
      triLodPage,
      cid
    );
    atomicAdd(&ctrl.visibleClusters, 1u);
    atomicAdd(&ctrl.visibleTriangles, triCnt);
    if (isPhase2) {
      atomicAdd(&ctrl.phase2Rescued, 1u);
    }
    if (isFallback) {
      atomicAdd(&ctrl.fallbackClusters, 1u);
    }
  }
}

@compute @workgroup_size(1)
fn reset_indirect() {
  let bVerts = array<u32, 4>(144u, 252u, 336u, 384u);
  for (var b = 0u; b < 4u; b = b + 1u) {
    ctrl.p1Indirect[b].vertexCount = bVerts[b];
    atomicStore(&ctrl.p1Indirect[b].instanceCount, 0u);
    ctrl.p1Indirect[b].firstVertex = b * 512u;
    ctrl.p1Indirect[b].firstInstance = 0u;

    ctrl.p2Indirect[b].vertexCount = bVerts[b];
    atomicStore(&ctrl.p2Indirect[b].instanceCount, 0u);
    ctrl.p2Indirect[b].firstVertex = b * 512u;
    ctrl.p2Indirect[b].firstInstance = 0u;
  }

  ctrl.p2WorkgroupX = 0u;
  ctrl.p2WorkgroupY = 0u;
  ctrl.p2WorkgroupZ = 0u;
  atomicStore(&ctrl.occludedCount, 0u);

  atomicStore(&ctrl.visibleClusters, 0u);
  atomicStore(&ctrl.visibleTriangles, 0u);
  atomicStore(&ctrl.frustumCulled, 0u);
  atomicStore(&ctrl.backfaceCulled, 0u);
  atomicStore(&ctrl.fallbackClusters, 0u);
  atomicStore(&ctrl.requestedGroups, 0u);
  atomicStore(&ctrl.occludedCulled, 0u);
  atomicStore(&ctrl.phase2Rescued, 0u);
}

@compute @workgroup_size(64)
fn cull_phase1(@builtin(global_invocation_id) gid: vec3<u32>) {
  let totalClusters = bitcast<u32>(uniforms.aabbExtentAndTotalClusters.w);
  let cid = gid.x;
  if (cid >= totalClusters) {
    return;
  }

  let flags = uniforms.params0.z;
  let frameIndex = uniforms.params0.x;
  let referenceMode = (flags & 4u) != 0u;
  let enableHiZ = (flags & 16u) != 0u;
  let prevHizReady = (flags & 32u) != 0u;
  let waitingHizWarmup = enableHiZ && !prevHizReady;

  // 24B Hot ClusterMeta read (3.3x fewer L2 lines on ~85%-culled clusters!)
  let hotBase = cid * 6u;
  let lodAndGroup = clustersRaw[hotBase + 5u];
  let ownLod = lodAndGroup & 0xFFu;
  let ownGroupId = (lodAndGroup >> 8u) & 0xFFFFFFu;

  var isFallback = false;
  var ownErrPx = 0.0;
  var pageId: u32;
  var slot: u32;
  var clusterDataOff: u32;
  var triCnt: u32;

  if (referenceMode) {
    if (ownLod != 0u) {
      return;
    }
    let coldBase = totalClusters * 6u + cid * 14u;
    pageId = clustersRaw[coldBase + 10u] & 0xFFFFu;
    slot = pageTable[pageId];
    if (slot == PAGE_NOT_RESIDENT) {
      return;
    }
    clusterDataOff = clustersRaw[coldBase + 12u];
    triCnt = (clustersRaw[coldBase + 13u] >> 16u) & 0x7FFFu;
  } else {
    let cullCamPos = uniforms.cullCamPosAndThresh.xyz;
    let errorThreshold = uniforms.cullCamPosAndThresh.w;
    let projScale = uniforms.camPosAndProjScale.w;
    let hasBypass = (flags & 64u) != 0u;

    let parentSphere = vec4<f32>(
      bitcast<f32>(clustersRaw[hotBase + 0u]),
      bitcast<f32>(clustersRaw[hotBase + 1u]),
      bitcast<f32>(clustersRaw[hotBase + 2u]),
      bitcast<f32>(clustersRaw[hotBase + 3u])
    );
    let parentError = bitcast<f32>(clustersRaw[hotBase + 4u]);

    // 1. Parent cut check FIRST (~85% of clusters exit BEFORE touching pageTable or Cold 56B meta!)
    let parentErrPx = projectError(parentError, parentSphere, cullCamPos, projScale);
    if (parentErrPx <= errorThreshold) {
      if (!hasBypass || !isForceRefine(ownGroupId)) {
        return;
      }
    }

    let coldBase = totalClusters * 6u + cid * 14u;
    pageId = clustersRaw[coldBase + 10u] & 0xFFFFu;
    slot = pageTable[pageId];
    let ownGrpReady = isGroupReady(ownGroupId);
    if (slot == PAGE_NOT_RESIDENT && ownGrpReady) {
      // Ghost-bypassed ancestor group: all children are ready & forceRefine=1 -> delegates with 0 bytes in VRAM!
      return;
    }
    let isReady = (slot != PAGE_NOT_RESIDENT) && ownGrpReady;
    if (!isReady && waitingHizWarmup) {
      return;
    }

    let cullSphere = vec4<f32>(
      bitcast<f32>(clustersRaw[coldBase + 0u]),
      bitcast<f32>(clustersRaw[coldBase + 1u]),
      bitcast<f32>(clustersRaw[coldBase + 2u]),
      bitcast<f32>(clustersRaw[coldBase + 3u])
    );
    let ownSphere = vec4<f32>(
      bitcast<f32>(clustersRaw[coldBase + 4u]),
      bitcast<f32>(clustersRaw[coldBase + 5u]),
      bitcast<f32>(clustersRaw[coldBase + 6u]),
      bitcast<f32>(clustersRaw[coldBase + 7u])
    );
    let ownError = bitcast<f32>(clustersRaw[coldBase + 8u]);
    let normalConePacked = clustersRaw[coldBase + 9u];
    let childGroupId = clustersRaw[coldBase + 11u];
    clusterDataOff = clustersRaw[coldBase + 12u];
    triCnt = (clustersRaw[coldBase + 13u] >> 16u) & 0x7FFFu;

    // 2. Own cut check & per-group child readiness
    ownErrPx = projectError(ownError, ownSphere, cullCamPos, projScale);
    let wantsFiner = (childGroupId != INVALID_GROUP) && ((ownErrPx > errorThreshold) || (hasBypass && isForceRefine(childGroupId)));

    // Direct target-cut requesting for non-resident ideal-cut clusters (1-RTT convergence!)
    // Bit 31 (0x80000000) marks direct target-cut draw demand so ghost-bypass never skips a drawn group!
    if (!isReady) {
      if (wantsFiner) {
        return;
      }
      if ((flags & 1u) != 0u && !sphereInFrustum(cullSphere, 1.0)) {
        return;
      }
      if ((flags & 2u) != 0u && isBackfaceCulled(cullSphere, normalConePacked, cullCamPos)) {
        return;
      }
      if (enableHiZ && prevHizReady && isOccludedByHiZ(cullSphere, uniforms.prevCullView, uniforms.prevCullProj)) {
        return;
      }
      let prio = packStreamPriority(parentErrPx) | 0x80000000u;
      let prev = atomicMax(&groupRequests[ownGroupId], prio);
      if (prev == 0u) {
        atomicAdd(&ctrl.requestedGroups, 1u);
      }
      return;
    }

    if (wantsFiner) {
      if (isGroupReady(childGroupId)) {
        // Child group is ready and active -> children handle rendering!
        return;
      }
      isFallback = true;
    }

    // 3. Frustum culling (BEFORE LRU touch & streaming request!)
    if ((flags & 1u) != 0u && !sphereInFrustum(cullSphere, 1.0)) {
      atomicAdd(&ctrl.frustumCulled, 1u);
      return;
    }

    // 4. Normal-cone backface culling
    if ((flags & 2u) != 0u && isBackfaceCulled(cullSphere, normalConePacked, cullCamPos)) {
      atomicAdd(&ctrl.backfaceCulled, 1u);
      return;
    }

    // 5. Phase 1 Hi-Z occlusion culling against previous frame's depth pyramid
    if (enableHiZ && prevHizReady && isOccludedByHiZ(cullSphere, uniforms.prevCullView, uniforms.prevCullProj)) {
      if ((flags & 128u) != 0u) {
        atomicAdd(&ctrl.occludedCulled, 1u);
      } else {
        let occIdx = atomicAdd(&ctrl.occludedCount, 1u);
        if (occIdx < uniforms.params0.w) {
          occludedCandidates[occIdx] = OccludedCandidate(
            cid,
            slot,
            select(0u, 1u, isFallback),
            bitcast<u32>(ownErrPx)
          );
        }
      }
      return;
    }

    // Confirmed visible! Keep owning page hot in LRU (on !prevHizValid warmup frames, defer LRU stamping
    // to cull_warmup_requests AFTER Hi-Z builds so occluded prev-camera pages immediately unlock on Frame 1!)
    if (!waitingHizWarmup && pageLastUsed[pageId] != frameIndex) {
      pageLastUsed[pageId] = frameIndex;
    }
    if (isFallback && childGroupId != INVALID_GROUP && !waitingHizWarmup) {
      let prio = packStreamPriority(ownErrPx);
      let prev = atomicMax(&groupRequests[childGroupId], prio);
      if (prev == 0u) {
        atomicAdd(&ctrl.requestedGroups, 1u);
      }
    }
  }

  writeVisibleEntry(false, cid, slot, clusterDataOff, triCnt, ownLod, pageId, isFallback);
}

@compute @workgroup_size(1)
fn prepare_phase2_dispatch() {
  let count = min(atomicLoad(&ctrl.occludedCount), uniforms.params0.w);
  ctrl.p2WorkgroupX = (count + 63u) / 64u;
  ctrl.p2WorkgroupY = select(0u, 1u, count > 0u);
  ctrl.p2WorkgroupZ = select(0u, 1u, count > 0u);
}

@compute @workgroup_size(64)
fn cull_phase2(@builtin(global_invocation_id) gid: vec3<u32>) {
  let count = min(atomicLoad(&ctrl.occludedCount), uniforms.params0.w);
  if (gid.x >= count) {
    return;
  }

  let totalClusters = bitcast<u32>(uniforms.aabbExtentAndTotalClusters.w);
  let cand = occludedCandidates[gid.x];
  let cid = cand.clusterId;
  let coldBase = totalClusters * 6u + cid * 14u;
  let cullSphere = vec4<f32>(
    bitcast<f32>(clustersRaw[coldBase + 0u]),
    bitcast<f32>(clustersRaw[coldBase + 1u]),
    bitcast<f32>(clustersRaw[coldBase + 2u]),
    bitcast<f32>(clustersRaw[coldBase + 3u])
  );

  if (isOccludedByHiZ(cullSphere, uniforms.cullView, uniforms.cullProj)) {
    atomicAdd(&ctrl.occludedCulled, 1u);
    return;
  }

  let pageId = clustersRaw[coldBase + 10u] & 0xFFFFu;
  let childGroupId = clustersRaw[coldBase + 11u];
  let clusterDataOff = clustersRaw[coldBase + 12u];
  let triCnt = (clustersRaw[coldBase + 13u] >> 16u) & 0x7FFFu;
  let ownLod = clustersRaw[cid * 6u + 5u] & 0xFFu;

  let frameIndex = uniforms.params0.x;
  if (pageLastUsed[pageId] != frameIndex) {
    pageLastUsed[pageId] = frameIndex;
  }

  if (cand.isFallback != 0u && childGroupId != INVALID_GROUP) {
    let prio = packStreamPriority(bitcast<f32>(cand.ownErrBits));
    let prev = atomicMax(&groupRequests[childGroupId], prio);
    if (prev == 0u) {
      atomicAdd(&ctrl.requestedGroups, 1u);
    }
  }

  writeVisibleEntry(true, cid, cand.pageSlot, clusterDataOff, triCnt, ownLod, pageId, cand.isFallback != 0u);
}

// Camera-cut Hi-Z warmup request pass: runs ONCE inside Frame 1 right after Phase-1 depth builds
// the new-camera Hi-Z pyramid, emitting 100% Hi-Z-culled streaming requests a full frame earlier!
@compute @workgroup_size(64)
fn cull_warmup_requests(@builtin(global_invocation_id) gid: vec3<u32>) {
  let totalClusters = bitcast<u32>(uniforms.aabbExtentAndTotalClusters.w);
  let cid = gid.x;
  if (cid >= totalClusters) { return; }

  let flags = uniforms.params0.z;
  if ((flags & 4u) != 0u) { return; } // skip reference mode

  let hotBase = cid * 6u;
  let lodAndGroup = clustersRaw[hotBase + 5u];
  let ownGroupId = (lodAndGroup >> 8u) & 0xFFFFFFu;
  let cullCamPos = uniforms.cullCamPosAndThresh.xyz;
  let errorThreshold = uniforms.cullCamPosAndThresh.w;
  let projScale = uniforms.camPosAndProjScale.w;
  let hasBypass = (flags & 64u) != 0u;

  let parentSphere = vec4<f32>(
    bitcast<f32>(clustersRaw[hotBase + 0u]),
    bitcast<f32>(clustersRaw[hotBase + 1u]),
    bitcast<f32>(clustersRaw[hotBase + 2u]),
    bitcast<f32>(clustersRaw[hotBase + 3u])
  );
  let parentError = bitcast<f32>(clustersRaw[hotBase + 4u]);
  let parentErrPx = projectError(parentError, parentSphere, cullCamPos, projScale);
  if (parentErrPx <= errorThreshold) {
    if (!hasBypass || !isForceRefine(ownGroupId)) { return; }
  }

  let coldBase = totalClusters * 6u + cid * 14u;
  let pageId = clustersRaw[coldBase + 10u] & 0xFFFFu;
  let slot = pageTable[pageId];
  let ownGrpReady = isGroupReady(ownGroupId);
  if (slot == PAGE_NOT_RESIDENT && ownGrpReady) { return; }
  let isReady = (slot != PAGE_NOT_RESIDENT) && ownGrpReady;

  let ownSphere = vec4<f32>(
    bitcast<f32>(clustersRaw[coldBase + 4u]),
    bitcast<f32>(clustersRaw[coldBase + 5u]),
    bitcast<f32>(clustersRaw[coldBase + 6u]),
    bitcast<f32>(clustersRaw[coldBase + 7u])
  );
  let ownError = bitcast<f32>(clustersRaw[coldBase + 8u]);
  let childGroupId = clustersRaw[coldBase + 11u];
  let ownErrPx = projectError(ownError, ownSphere, cullCamPos, projScale);
  let wantsFiner = (childGroupId != INVALID_GROUP) && ((ownErrPx > errorThreshold) || (hasBypass && isForceRefine(childGroupId)));

  let needsReq = (!isReady && !wantsFiner) || (isReady && wantsFiner && !isGroupReady(childGroupId));
  let isRenderableLeaf = isReady && (!wantsFiner || !isGroupReady(childGroupId));
  if (!needsReq && !isRenderableLeaf) { return; }

  let cullSphere = vec4<f32>(
    bitcast<f32>(clustersRaw[coldBase + 0u]),
    bitcast<f32>(clustersRaw[coldBase + 1u]),
    bitcast<f32>(clustersRaw[coldBase + 2u]),
    bitcast<f32>(clustersRaw[coldBase + 3u])
  );
  if ((flags & 1u) != 0u && !sphereInFrustum(cullSphere, 1.0)) { return; }
  let normalConePacked = clustersRaw[coldBase + 9u];
  if ((flags & 2u) != 0u && isBackfaceCulled(cullSphere, normalConePacked, cullCamPos)) { return; }
  if (isOccludedByHiZ(cullSphere, uniforms.cullView, uniforms.cullProj)) { return; }

  if (isRenderableLeaf) {
    let frameIndex = uniforms.params0.x;
    if (pageLastUsed[pageId] != frameIndex) {
      pageLastUsed[pageId] = frameIndex;
    }
  }
  if (!needsReq) { return; }

  if (!isReady) {
    let prio = packStreamPriority(parentErrPx) | 0x80000000u;
    let prev = atomicMax(&groupRequests[ownGroupId], prio);
    if (prev == 0u) { atomicAdd(&ctrl.requestedGroups, 1u); }
  } else {
    let prio = packStreamPriority(ownErrPx);
    let prev = atomicMax(&groupRequests[childGroupId], prio);
    if (prev == 0u) { atomicAdd(&ctrl.requestedGroups, 1u); }
  }
}
