// 修改自 webgpu-virtual-mesh（Apache-2.0，https://github.com/ericflo/webgpu-virtual-mesh，commit 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167）；
// 由 feng3d 贡献者于 2026-12-16 vendor 到 feng3d 离线资产管线（仅添加本来源/修改声明，算法与实现未改动）；详见 THIRD_PARTY_NOTICES.md。
#pragma once

#include "mesh_gen.hpp"
#include "meshlet_partition.hpp"
#include "vgm_format.hpp"

#include <algorithm>
#include <array>
#include <cassert>
#include <cmath>
#include <cstdint>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <numeric>
#include <queue>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace vgm {

// Symmetric 4x4 error quadric stored in 10 doubles + area weight & plane count for exact world-unit error
struct Quadric {
    double q[10] = {0, 0, 0, 0, 0, 0, 0, 0, 0, 0};
    double weight = 0.0;
    double planeCount = 0.0;

    // Plane ax + by + cz + d = 0 with unit normal (a, b, c)
    void addPlane(double a, double b, double c, double d, double w) {
        q[0] += w * a * a;
        q[1] += w * a * b;
        q[2] += w * a * c;
        q[3] += w * a * d;
        q[4] += w * b * b;
        q[5] += w * b * c;
        q[6] += w * b * d;
        q[7] += w * c * c;
        q[8] += w * c * d;
        q[9] += w * d * d;
        weight += w;
        planeCount += 1.0;
    }

    Quadric operator+(const Quadric& o) const {
        Quadric r;
        for (int i = 0; i < 10; ++i) r.q[i] = q[i] + o.q[i];
        r.weight = weight + o.weight;
        r.planeCount = planeCount + o.planeCount;
        return r;
    }

    Quadric& operator+=(const Quadric& o) {
        for (int i = 0; i < 10; ++i) q[i] += o.q[i];
        weight += o.weight;
        planeCount += o.planeCount;
        return *this;
    }

    // Raw weighted squared distance sum
    double evaluateRaw(const Vec3& p) const {
        double x = p.x, y = p.y, z = p.z;
        double val = q[0] * x * x + 2.0 * q[1] * x * y + 2.0 * q[2] * x * z + 2.0 * q[3] * x
                   + q[4] * y * y + 2.0 * q[5] * y * z + 2.0 * q[6] * y
                   + q[7] * z * z + 2.0 * q[8] * z
                   + q[9];
        return val > 0.0 ? val : 0.0;
    }

    // Non-diluted L2 plane displacement in exact world-space units (normalized by average face weight,
    // NOT total weight across all 12 incident faces which artificially dilutes peak displacement!)
    double evaluateWorldError(const Vec3& p) const {
        if (weight <= 1e-12 || planeCount <= 0.5) return 0.0;
        double avgFaceW = weight / planeCount;
        return std::sqrt(evaluateRaw(p) / std::max(avgFaceW, 1e-12));
    }

    // Solve 3x3 symmetric system for optimal vertex position; returns false if singular/ill-conditioned
    bool solveOptimal(Vec3& outPos) const {
        double a00 = q[0], a01 = q[1], a02 = q[2];
        double a11 = q[4], a12 = q[5];
        double a22 = q[7];
        double b0 = -q[3], b1 = -q[6], b2 = -q[8];

        double c00 = a11 * a22 - a12 * a12;
        double c01 = a02 * a12 - a01 * a22;
        double c02 = a01 * a12 - a02 * a11;
        double c11 = a00 * a22 - a02 * a02;
        double c12 = a01 * a02 - a00 * a12;
        double c22 = a00 * a11 - a01 * a01;

        double det = a00 * c00 + a01 * c01 + a02 * c02;
        double scale = (a00 + a11 + a22);
        if (std::abs(det) <= 1e-12 * std::max(1.0, scale * scale * scale)) {
            return false;
        }
        double invDet = 1.0 / det;
        outPos.x = static_cast<float>((c00 * b0 + c01 * b1 + c02 * b2) * invDet);
        outPos.y = static_cast<float>((c01 * b0 + c11 * b1 + c12 * b2) * invDet);
        outPos.z = static_cast<float>((c02 * b0 + c12 * b1 + c22 * b2) * invDet);
        return std::isfinite(outPos.x) && std::isfinite(outPos.y) && std::isfinite(outPos.z);
    }
};

struct SimplifiedGroupOutput {
    struct NewVert {
        Vec3 pos;
        Vec3 normal;
        Vec2 uv;
        float cavity;
    };
    // Triangles referencing either existing global verts (id < 0x80000000) or newVerts (id & 0x7FFFFFFF)
    std::vector<uint32_t> triVerts; // 3 * outTriCount
    std::vector<NewVert> newVerts;
    float localError = 0.0f;
};

constexpr uint32_t NEW_VERT_FLAG = 0x80000000u;

// Exact closest point & barycentric coordinates on triangle (a, b, c) (Ericson §5.1.5)
inline Vec3 closestPointOnTriangleBary(
    const Vec3& p, const Vec3& a, const Vec3& b, const Vec3& c,
    float& l0, float& l1, float& l2
) {
    Vec3 ab = b - a;
    Vec3 ac = c - a;
    Vec3 ap = p - a;
    float d1 = dot(ab, ap);
    float d2 = dot(ac, ap);
    if (d1 <= 0.0f && d2 <= 0.0f) { l0 = 1.0f; l1 = 0.0f; l2 = 0.0f; return a; }

    Vec3 bp = p - b;
    float d3 = dot(ab, bp);
    float d4 = dot(ac, bp);
    if (d3 >= 0.0f && d4 <= d3) { l0 = 0.0f; l1 = 1.0f; l2 = 0.0f; return b; }

    float vc = d1 * d4 - d3 * d2;
    if (vc <= 0.0f && d1 >= 0.0f && d3 <= 0.0f) {
        float v = d1 / std::max(d1 - d3, 1e-20f);
        l0 = 1.0f - v; l1 = v; l2 = 0.0f;
        return a + ab * v;
    }

    Vec3 cp = p - c;
    float d5 = dot(ab, cp);
    float d6 = dot(ac, cp);
    if (d6 >= 0.0f && d5 <= d6) { l0 = 0.0f; l1 = 0.0f; l2 = 1.0f; return c; }

    float vb = d5 * d2 - d1 * d6;
    if (vb <= 0.0f && d2 >= 0.0f && d6 <= 0.0f) {
        float w = d2 / std::max(d2 - d6, 1e-20f);
        l0 = 1.0f - w; l1 = 0.0f; l2 = w;
        return a + ac * w;
    }

    float va = d3 * d6 - d5 * d4;
    if (va <= 0.0f && (d4 - d3) >= 0.0f && (d5 - d6) >= 0.0f) {
        float w = (d4 - d3) / std::max((d4 - d3) + (d5 - d6), 1e-20f);
        l0 = 0.0f; l1 = 1.0f - w; l2 = w;
        return b + (c - b) * w;
    }

    float denom = 1.0f / std::max(va + vb + vc, 1e-20f);
    float v = vb * denom;
    float w = vc * denom;
    l0 = 1.0f - v - w;
    l1 = v;
    l2 = w;
    return a + ab * v + ac * w;
}

// Boundary-locked QEM edge-collapse simplifier operating on a single cluster group (~512 tris)
inline SimplifiedGroupOutput simplifyGroupBoundaryLocked(
    const std::vector<Vec3>& globalPositions,
    const std::vector<Vec3>& globalNormals,
    const std::vector<Vec2>& globalUvs,
    bool hasUvs,
    const std::vector<float>& globalCavity,
    const std::vector<uint32_t>& groupTris, // 3 * inTris global vertex indices
    const std::vector<uint8_t>& globalVertexLocked,
    const QuantGrid& quantGrid,
    uint32_t targetTris,
    bool allowDisconnectedLod = false
) {
    SimplifiedGroupOutput out;
    const uint32_t inTris = static_cast<uint32_t>(groupTris.size() / 3);
    if (inTris == 0) return out;

    // 1. Compact unique global vertices into local IDs [0..nv-1]
    std::vector<uint32_t> localToGlobal;
    localToGlobal.reserve(inTris * 2);
    for (uint32_t gv : groupTris) localToGlobal.push_back(gv);
    std::sort(localToGlobal.begin(), localToGlobal.end());
    localToGlobal.erase(std::unique(localToGlobal.begin(), localToGlobal.end()), localToGlobal.end());
    const uint32_t nv = static_cast<uint32_t>(localToGlobal.size());

    struct LocalVert {
        Vec3 pos;
        Vec3 normal;
        Vec2 uv;
        float cavity;
        uint32_t globalId; // original globalId or INVALID_IDX if moved/newly created
        bool locked;
        bool alive;
        Quadric Q;
        std::vector<uint32_t> tris;
    };

    struct LocalTri {
        uint32_t v[3];
        Vec3 normal;
        bool alive;
    };

    std::vector<LocalVert> verts(nv);
    std::vector<Vec3> origPos(nv);
    std::vector<Vec3> origNorm(nv);
    std::vector<float> origCav(nv);
    std::vector<uint32_t> vertRep(nv);
    for (uint32_t i = 0; i < nv; ++i) {
        uint32_t gv = localToGlobal[i];
        verts[i].pos = globalPositions[gv];
        verts[i].normal = globalNormals[gv];
        verts[i].uv = hasUvs ? globalUvs[gv] : Vec2{0.0f, 0.0f};
        verts[i].cavity = globalCavity[gv];
        verts[i].globalId = gv;
        verts[i].locked = (globalVertexLocked[gv] != 0);
        verts[i].alive = true;
        origPos[i] = verts[i].pos;
        origNorm[i] = verts[i].normal;
        origCav[i] = verts[i].cavity;
        vertRep[i] = i;
    }

    struct OrigTri {
        uint32_t v[3];
        Vec3 fn;
        float area;
    };
    std::vector<OrigTri> origTris;
    origTris.reserve(inTris);

    std::vector<LocalTri> tris(inTris);
    for (uint32_t t = 0; t < inTris; ++t) {
        tris[t].alive = true;
        for (int k = 0; k < 3; ++k) {
            uint32_t gv = groupTris[t * 3 + k];
            auto it = std::lower_bound(localToGlobal.begin(), localToGlobal.end(), gv);
            uint32_t lv = static_cast<uint32_t>(it - localToGlobal.begin());
            tris[t].v[k] = lv;
            verts[lv].tris.push_back(t);
        }
    }

    // 2. Compute face planes & vertex error quadrics (area + small floor weighting)
    auto edgeKey = [](uint32_t a, uint32_t b) -> uint64_t {
        if (a > b) std::swap(a, b);
        return (static_cast<uint64_t>(a) << 32) | static_cast<uint64_t>(b);
    };

    std::unordered_map<uint64_t, uint32_t> edgeTriCounts;
    edgeTriCounts.reserve(inTris * 3);

    for (uint32_t t = 0; t < inTris; ++t) {
        const Vec3& p0 = verts[tris[t].v[0]].pos;
        const Vec3& p1 = verts[tris[t].v[1]].pos;
        const Vec3& p2 = verts[tris[t].v[2]].pos;
        Vec3 cr = cross(p1 - p0, p2 - p0);
        float len = length(cr);
        float area = 0.5f * len;
        if (len > 1e-12f) {
            Vec3 n = cr / len;
            tris[t].normal = n;
            origTris.push_back({{tris[t].v[0], tris[t].v[1], tris[t].v[2]}, n, area});
            double d = -static_cast<double>(dot(n, p0));
            double w = static_cast<double>(area) + 1e-7;
            for (int k = 0; k < 3; ++k) {
                verts[tris[t].v[k]].Q.addPlane(n.x, n.y, n.z, d, w);
            }
        } else {
            tris[t].normal = {0, 1, 0};
            tris[t].alive = false;
        }
        for (int e = 0; e < 3; ++e) {
            edgeTriCounts[edgeKey(tris[t].v[e], tris[t].v[(e + 1) % 3])]++;
        }
    }

    // Detect local boundary edges:
    // - Inter-group seam vertices ALREADY have `verts[v].locked == true` from `globalVertexLocked`.
    // - Open global outer-perimeter vertices (e.g., ocean border of an open-world terrain) are NOT locked,
    //   allowing the outer perimeter to coarsen all the way to root while preserving 100% bit-exact inter-group seams!
    std::vector<uint8_t> isOpenBorder(nv, 0u);
    for (uint32_t t = 0; t < inTris; ++t) {
        if (!tris[t].alive) continue;
        for (int e = 0; e < 3; ++e) {
            uint32_t a = tris[t].v[e];
            uint32_t b = tris[t].v[(e + 1) % 3];
            if (edgeTriCounts[edgeKey(a, b)] == 1) {
                if (!verts[a].locked) isOpenBorder[a] = 1u;
                if (!verts[b].locked) isOpenBorder[b] = 1u;
                Vec3 edgeDir = verts[b].pos - verts[a].pos;
                float edgeLen = length(edgeDir);
                Vec3 perp = cross(edgeDir, tris[t].normal);
                float pLen = length(perp);
                if (pLen > 1e-12f) {
                    Vec3 bn = perp / pLen;
                    double d = -static_cast<double>(dot(bn, verts[a].pos));
                    double bw = static_cast<double>(edgeLen * edgeLen) * 6.0 + 1e-6;
                    verts[a].Q.addPlane(bn.x, bn.y, bn.z, d, bw);
                    verts[b].Q.addPlane(bn.x, bn.y, bn.z, d, bw);
                }
            }
        }
    }

    // 3. Priority queue of candidate edge collapses
    struct CollapseCand {
        double cost;       // priority metric (raw quadric + normal/shape penalty)
        double worldErr;   // true world-space error estimate
        uint32_t u;        // vertex removed (unlocked)
        uint32_t v;        // vertex kept (may be locked)
        Vec3 targetPos;
        uint32_t versionU;
        uint32_t versionV;
        bool operator>(const CollapseCand& o) const { return cost > o.cost; }
    };

    std::vector<uint32_t> vertVersion(nv, 0u);
    std::priority_queue<CollapseCand, std::vector<CollapseCand>, std::greater<CollapseCand>> pq;

    auto evaluateEdge = [&](uint32_t a, uint32_t b, CollapseCand& cand) -> bool {
        if (!verts[a].alive || !verts[b].alive || a == b) return false;
        bool lockA = verts[a].locked;
        bool lockB = verts[b].locked;
        if (lockA && lockB) return false; // NEVER collapse two locked vertices!

        // Ensure u is the unlocked vertex being collapsed into v
        uint32_t u = a, v = b;
        if (lockA && !lockB) {
            u = b;
            v = a;
        } else if (!lockA && !lockB) {
            // Never pull an open outer-perimeter vertex inward into the interior!
            if (isOpenBorder[a] && !isOpenBorder[b]) {
                u = b;
                v = a;
            }
        }

        Quadric Qsum = verts[u].Q + verts[v].Q;
        Vec3 pOpt;
        if (verts[v].locked || (isOpenBorder[v] && !isOpenBorder[u])) {
            // Must land EXACTLY on locked seam vertex (or outer perimeter vertex)
            pOpt = verts[v].pos;
        } else {
            // Try optimal 3D QEM position; also compute exact analytical minimum along segment [u, v]
            // so rank-1/rank-2 creases & flat walls land on the exact QEM minimum without sliver drift!
            Vec3 mid = (verts[u].pos + verts[v].pos) * 0.5f;
            Vec3 ed = verts[v].pos - verts[u].pos;
            float edgeLen = length(ed);

            // Analytical 1D quadratic minimization along p(t) = u + t * ed, t in [0, 1]
            double dx = ed.x, dy = ed.y, dz = ed.z;
            double ux = verts[u].pos.x, uy = verts[u].pos.y, uz = verts[u].pos.z;
            double adx = Qsum.q[0] * dx + Qsum.q[1] * dy + Qsum.q[2] * dz;
            double ady = Qsum.q[1] * dx + Qsum.q[4] * dy + Qsum.q[5] * dz;
            double adz = Qsum.q[2] * dx + Qsum.q[5] * dy + Qsum.q[7] * dz;
            double quadA = dx * adx + dy * ady + dz * adz;
            double quadB = ux * adx + uy * ady + uz * adz + Qsum.q[3] * dx + Qsum.q[6] * dy + Qsum.q[8] * dz;
            float tSeg = (quadA > 1e-18) ? static_cast<float>(std::clamp(-quadB / quadA, 0.0, 1.0)) : 0.5f;
            Vec3 pSeg = verts[u].pos + ed * tSeg;
            double eSeg = Qsum.evaluateRaw(pSeg);

            Vec3 solved;
            bool ok = Qsum.solveOptimal(solved);
            if (ok && length(solved - mid) <= edgeLen * 0.85f + 1e-5f && Qsum.evaluateRaw(solved) <= eSeg) {
                pOpt = solved;
            } else {
                pOpt = pSeg;
            }
            // Snap candidate onto global quantization lattice immediately
            pOpt = quantGrid.snap(pOpt);
        }

        double rawQ = Qsum.evaluateRaw(pOpt);
        double qemWorldErr = Qsum.evaluateWorldError(pOpt);

        // True perpendicular surface pull & curvature/normal/cavity shading error
        float edgeLen = length(verts[v].pos - verts[u].pos);
        double perpPullU = std::abs(static_cast<double>(dot(pOpt - verts[u].pos, verts[u].normal)));
        double perpPullV = std::abs(static_cast<double>(dot(pOpt - verts[v].pos, verts[v].normal)));
        double perpPull = std::max(perpPullU, perpPullV);

        float nDot = std::clamp(dot(verts[u].normal, verts[v].normal), -1.0f, 1.0f);
        float sinHalfAngle = std::sqrt(std::max(0.0f, (1.0f - nDot) * 0.5f));
        double creaseSagErr = static_cast<double>(edgeLen * sinHalfAngle) * 0.44;

        float cavDiff = std::abs(verts[u].cavity - verts[v].cavity);
        double cavityWorldErr = static_cast<double>(edgeLen * cavDiff) * 0.28;

        double uvSeamPen = 0.0;
        if (hasUvs) {
            float du = verts[u].uv.u - verts[v].uv.u;
            float dv = verts[u].uv.v - verts[v].uv.v;
            float uvD2 = du * du + dv * dv;
            if (uvD2 > 0.02f) {
                uvSeamPen = static_cast<double>(uvD2 * edgeLen * edgeLen) * 50.0;
            }
        }

        // Perceptually calibrated world-space error capturing geometry, normal creases & cavity contrast
        double combinedWorldErr = std::max({qemWorldErr * 0.68, perpPull * 0.72, creaseSagErr, cavityWorldErr});

        // Strong attribute-aware priority ordering: collapse flat uniform-cavity interiors first,
        // preserving high-contrast carved ridges, creases & grooves at the exact same triangle count!
        // Collapsing into a Dirichlet-locked seam vertex prevents L2 attribute compensation, so weight it 2x!
        double avgW = (Qsum.planeCount > 0.5) ? (Qsum.weight / Qsum.planeCount) : 1e-6;
        double lockMult = verts[v].locked ? 2.0 : 1.0;
        double attrPenalty =
            (creaseSagErr * creaseSagErr * 18.0 + cavityWorldErr * cavityWorldErr * 14.0 + uvSeamPen) *
            lockMult * std::max(avgW, 1e-6);
        double cost = rawQ + attrPenalty;

        cand.cost = cost;
        cand.worldErr = combinedWorldErr;
        cand.u = u;
        cand.v = v;
        cand.targetPos = pOpt;
        cand.versionU = vertVersion[u];
        cand.versionV = vertVersion[v];
        return true;
    };

    // Push all initial unique edges
    for (const auto& kv : edgeTriCounts) {
        uint32_t a = static_cast<uint32_t>(kv.first >> 32);
        uint32_t b = static_cast<uint32_t>(kv.first & 0xFFFFFFFFu);
        CollapseCand c;
        if (evaluateEdge(a, b, c)) {
            pq.push(c);
        }
    }

    // Helper: check topological Link Condition + normal flip guard before collapsing u -> v
    std::vector<uint32_t> nbrU, nbrV;
    nbrU.reserve(16);
    nbrV.reserve(16);

    auto canCollapse = [&](uint32_t u, uint32_t v, const Vec3& targetPos) -> bool {
        nbrU.clear();
        nbrV.clear();
        uint32_t sharedEdgeTris = 0;

        for (uint32_t t : verts[u].tris) {
            if (!tris[t].alive) continue;
            bool hasV = false;
            for (int k = 0; k < 3; ++k) {
                uint32_t w = tris[t].v[k];
                if (w == v) hasV = true;
                else if (w != u) nbrU.push_back(w);
            }
            if (hasV) sharedEdgeTris++;
        }
        if (sharedEdgeTris == 0) return false;

        for (uint32_t t : verts[v].tris) {
            if (!tris[t].alive) continue;
            for (int k = 0; k < 3; ++k) {
                uint32_t w = tris[t].v[k];
                if (w != v && w != u) nbrV.push_back(w);
            }
        }

        std::sort(nbrU.begin(), nbrU.end());
        nbrU.erase(std::unique(nbrU.begin(), nbrU.end()), nbrU.end());
        std::sort(nbrV.begin(), nbrV.end());
        nbrV.erase(std::unique(nbrV.begin(), nbrV.end()), nbrV.end());

        // Count common neighbors |N(u) ∩ N(v)|
        uint32_t common = 0;
        size_t i = 0, j = 0;
        while (i < nbrU.size() && j < nbrV.size()) {
            if (nbrU[i] == nbrV[j]) { common++; i++; j++; }
            else if (nbrU[i] < nbrV[j]) i++;
            else j++;
        }
        // Strict Link Condition: prevents non-manifold folds & preserves boundary edge loops
        if (common != sharedEdgeTris) return false;

        // Check normal inversion and degenerate slivers on all surviving incident triangles
        auto checkTriList = [&](uint32_t vertId) -> bool {
            for (uint32_t t : verts[vertId].tris) {
                if (!tris[t].alive) continue;
                uint32_t v0 = tris[t].v[0], v1 = tris[t].v[1], v2 = tris[t].v[2];
                // Skip triangles that contain BOTH u and v (they will be removed)
                bool hasU = (v0 == u || v1 == u || v2 == u);
                bool hasV = (v0 == v || v1 == v || v2 == v);
                if (hasU && hasV) continue;

                Vec3 p0 = (v0 == u || v0 == v) ? targetPos : verts[v0].pos;
                Vec3 p1 = (v1 == u || v1 == v) ? targetPos : verts[v1].pos;
                Vec3 p2 = (v2 == u || v2 == v) ? targetPos : verts[v2].pos;
                Vec3 cr = cross(p1 - p0, p2 - p0);
                float len = length(cr);
                if (len <= 1e-11f) return false;
                Vec3 newN = cr / len;
                if (dot(newN, tris[t].normal) < 0.25f) return false;
            }
            return true;
        };

        return checkTriList(u) && checkTriList(v);
    };

    uint32_t aliveTris = 0;
    for (const auto& t : tris) if (t.alive) aliveTris++;

    double maxCollapseWorldErr = 0.0;
    std::vector<uint32_t> affectedNbrs;
    affectedNbrs.reserve(24);

    while (aliveTris > targetTris && !pq.empty()) {
        CollapseCand c = pq.top();
        pq.pop();

        if (!verts[c.u].alive || !verts[c.v].alive) continue;
        if (vertVersion[c.u] != c.versionU || vertVersion[c.v] != c.versionV) continue;
        if (verts[c.u].locked) continue;

        if (!canCollapse(c.u, c.v, c.targetPos)) continue;

        // Execute collapse: remove u, merge into v
        maxCollapseWorldErr = std::max(maxCollapseWorldErr, c.worldErr);

        uint32_t u = c.u;
        uint32_t v = c.v;
        verts[u].alive = false;
        vertRep[u] = v;

        if (!verts[v].locked) {
            float dU = length(c.targetPos - verts[u].pos);
            float dV = length(c.targetPos - verts[v].pos);
            float tBlend = (dU + dV > 1e-8f) ? (dV / (dU + dV)) : 0.5f;
            float areaFracU = static_cast<float>(
                verts[u].Q.weight / std::max(verts[u].Q.weight + verts[v].Q.weight, 1e-12)
            );
            // Area + proximity filtered shading attributes represent the integrated LOD-0 BRDF patch!
            float attrAlphaU = std::clamp(0.55f * tBlend + 0.45f * areaFracU, 0.0f, 1.0f);
            verts[v].pos = c.targetPos;
            verts[v].normal = normalize(verts[v].normal * (1.0f - attrAlphaU) + verts[u].normal * attrAlphaU);
            if (hasUvs) {
                verts[v].uv = verts[v].uv * (1.0f - tBlend) + verts[u].uv * tBlend;
            }
            verts[v].cavity = verts[v].cavity * (1.0f - attrAlphaU) + verts[u].cavity * attrAlphaU;
            verts[v].globalId = INVALID_IDX; // mark as newly created unlocked vertex
        }
        verts[v].Q += verts[u].Q;
        vertVersion[v]++;

        // Rewire triangles incident to u
        for (uint32_t t : verts[u].tris) {
            if (!tris[t].alive) continue;
            bool hasV = false;
            for (int k = 0; k < 3; ++k) {
                if (tris[t].v[k] == v) hasV = true;
            }
            if (hasV) {
                tris[t].alive = false;
                aliveTris--;
            } else {
                for (int k = 0; k < 3; ++k) {
                    if (tris[t].v[k] == u) tris[t].v[k] = v;
                }
                verts[v].tris.push_back(t);
            }
        }
        verts[u].tris.clear();

        // Compact v.tris & recompute incident face normals + gather unique neighbors to re-evaluate
        affectedNbrs.clear();
        size_t writeIdx = 0;
        for (size_t i = 0; i < verts[v].tris.size(); ++i) {
            uint32_t t = verts[v].tris[i];
            if (!tris[t].alive) continue;
            verts[v].tris[writeIdx++] = t;
            const Vec3& p0 = verts[tris[t].v[0]].pos;
            const Vec3& p1 = verts[tris[t].v[1]].pos;
            const Vec3& p2 = verts[tris[t].v[2]].pos;
            tris[t].normal = normalize(cross(p1 - p0, p2 - p0));
            for (int k = 0; k < 3; ++k) {
                uint32_t w = tris[t].v[k];
                if (w != v && verts[w].alive) affectedNbrs.push_back(w);
            }
        }
        verts[v].tris.resize(writeIdx);

        std::sort(affectedNbrs.begin(), affectedNbrs.end());
        affectedNbrs.erase(std::unique(affectedNbrs.begin(), affectedNbrs.end()), affectedNbrs.end());

        for (uint32_t w : affectedNbrs) {
            CollapseCand nextC;
            if (evaluateEdge(v, w, nextC)) {
                pq.push(nextC);
            }
        }
    }

    // Optional disconnected-component LOD fallback (e.g., 3D solid-needle foliage / multi-plank props):
    // When edge collapses stall because thousands of tiny disconnected micro-shells have no shared edges,
    // prune the smallest-area unlocked triangles evenly across the group while accounting for their geometric span.
    if (allowDisconnectedLod && aliveTris > targetTris) {
        struct PruneCand {
            float key;
            float span;
            uint32_t t;
        };
        std::vector<PruneCand> cands;
        cands.reserve(aliveTris);
        for (uint32_t t = 0; t < inTris; ++t) {
            if (!tris[t].alive) continue;
            uint32_t a = tris[t].v[0], b = tris[t].v[1], c = tris[t].v[2];
            if (a == b || b == c || c == a) continue;
            if (verts[a].locked || verts[b].locked || verts[c].locked) continue;
            Vec3 cr = cross(verts[b].pos - verts[a].pos, verts[c].pos - verts[a].pos);
            float crLen = length(cr);
            float area = 0.5f * crLen;
            float span = std::sqrt(std::max(crLen, 1e-12f));
            // Deterministic hash keeps evenly distributed needle/plank density instead of balding one side
            uint32_t h = (t * 2654435761u) ^ (a * 2246822519u);
            h ^= h >> 16;
            float h01 = static_cast<float>(h & 0xffffu) * (1.0f / 65535.0f);
            cands.push_back({area * (0.65f + 0.70f * h01), span, t});
        }
        std::sort(cands.begin(), cands.end(), [](const PruneCand& x, const PruneCand& y) {
            return x.key < y.key;
        });
        for (const auto& pc : cands) {
            if (aliveTris <= targetTris) break;
            tris[pc.t].alive = false;
            aliveTris--;
            maxCollapseWorldErr = std::max(maxCollapseWorldErr, static_cast<double>(pc.span) * 0.55);
        }
    }

    // 4. Exact Area-Weighted Least-Squares Attribute Projection (L2-Optimal Normal & Cavity Transfer)
    //    Finds the mathematically minimum-MSE piecewise-linear normal & cavity field on the simplified mesh
    //    matching the finer surface via 3-point degree-2 Hammer-Stroud quadrature, with Dirichlet-locked
    //    group boundary vertices so cross-LOD seams stay 100% bit-exact!
    struct CoarseTri {
        uint32_t v[3];
        Vec3 p0, p1, p2;
        Vec3 fn;
        float charWidth;
        float minX, minY, minZ, maxX, maxY, maxZ;
    };
    std::vector<CoarseTri> coarseTris;
    coarseTris.reserve(aliveTris);
    std::vector<int32_t> triToCoarse(inTris, -1);

    for (uint32_t t = 0; t < inTris; ++t) {
        if (!tris[t].alive) continue;
        uint32_t a = tris[t].v[0], b = tris[t].v[1], c = tris[t].v[2];
        if (a == b || b == c || c == a) continue;
        const Vec3& p0 = verts[a].pos;
        const Vec3& p1 = verts[b].pos;
        const Vec3& p2 = verts[c].pos;
        Vec3 cr = cross(p1 - p0, p2 - p0);
        float crLen = length(cr);
        CoarseTri ct;
        ct.v[0] = a; ct.v[1] = b; ct.v[2] = c;
        ct.p0 = p0; ct.p1 = p1; ct.p2 = p2;
        ct.fn = (crLen > 1e-12f) ? (cr / crLen) : Vec3{0.0f, 1.0f, 0.0f};
        ct.charWidth = std::sqrt(std::max(crLen, 0.0f)); // sqrt(2 * area) = characteristic triangle edge
        ct.minX = std::min({p0.x, p1.x, p2.x});
        ct.minY = std::min({p0.y, p1.y, p2.y});
        ct.minZ = std::min({p0.z, p1.z, p2.z});
        ct.maxX = std::max({p0.x, p1.x, p2.x});
        ct.maxY = std::max({p0.y, p1.y, p2.y});
        ct.maxZ = std::max({p0.z, p1.z, p2.z});
        triToCoarse[t] = static_cast<int32_t>(coarseTris.size());
        coarseTris.push_back(ct);
    }

    std::vector<int32_t> vertToFree(nv, -1);
    std::vector<uint32_t> freeToVert;
    freeToVert.reserve(nv);
    for (uint32_t i = 0; i < nv; ++i) {
        if (verts[i].alive && !verts[i].locked) {
            vertToFree[i] = static_cast<int32_t>(freeToVert.size());
            freeToVert.push_back(i);
        }
    }
    const uint32_t nFree = static_cast<uint32_t>(freeToVert.size());
    const uint32_t nCoarse = static_cast<uint32_t>(coarseTris.size());

    if (nFree > 0 && nCoarse > 0 && !origTris.empty()) {
        auto findRep = [&](uint32_t x) -> uint32_t {
            uint32_t r = x;
            while (vertRep[r] != r) r = vertRep[r];
            while (vertRep[x] != r) {
                uint32_t nxt = vertRep[x];
                vertRep[x] = r;
                x = nxt;
            }
            return r;
        };

        std::vector<double> diag(nFree, 0.0);
        std::vector<std::vector<std::pair<uint32_t, double>>> offDiag(nFree);
        for (uint32_t i = 0; i < nFree; ++i) offDiag[i].reserve(8);
        std::vector<double> rhsNx(nFree, 0.0), rhsNy(nFree, 0.0), rhsNz(nFree, 0.0);
        std::vector<double> rhsCav(hasUvs ? 0 : nFree, 0.0);

        auto addOff = [&](uint32_t fu, uint32_t fv, double wVal) {
            auto& row = offDiag[fu];
            for (auto& kv : row) {
                if (kv.first == fv) {
                    kv.second += wVal;
                    return;
                }
            }
            row.push_back({fv, wVal});
        };

        constexpr float qBary[3][3] = {
            {2.0f / 3.0f, 1.0f / 6.0f, 1.0f / 6.0f},
            {1.0f / 6.0f, 2.0f / 3.0f, 1.0f / 6.0f},
            {1.0f / 6.0f, 1.0f / 6.0f, 2.0f / 3.0f}
        };

        std::vector<uint32_t> seedCoarse;
        seedCoarse.reserve(24);

        for (const OrigTri& ot : origTris) {
            const uint32_t oa = ot.v[0], ob = ot.v[1], oc = ot.v[2];
            const Vec3& op0 = origPos[oa];
            const Vec3& op1 = origPos[ob];
            const Vec3& op2 = origPos[oc];
            const Vec3& on0 = origNorm[oa];
            const Vec3& on1 = origNorm[ob];
            const Vec3& on2 = origNorm[oc];
            const float oc0 = origCav[oa];
            const float oc1 = origCav[ob];
            const float oc2 = origCav[oc];
            const double qw = static_cast<double>(ot.area) * (1.0 / 3.0);

            // Gather immediate local 1-ring coarse triangles via union-find reps for ultra-tight initial bound
            seedCoarse.clear();
            uint32_t reps[3] = {findRep(oa), findRep(ob), findRep(oc)};
            for (int r = 0; r < 3; ++r) {
                if (r > 0 && reps[r] == reps[r - 1]) continue;
                if (r == 2 && reps[2] == reps[0]) continue;
                for (uint32_t tIdx : verts[reps[r]].tris) {
                    int32_t ci = triToCoarse[tIdx];
                    if (ci >= 0) seedCoarse.push_back(static_cast<uint32_t>(ci));
                }
            }

            for (int q = 0; q < 3; ++q) {
                float u0 = qBary[q][0], u1 = qBary[q][1], u2 = qBary[q][2];
                Vec3 qp = op0 * u0 + op1 * u1 + op2 * u2;
                Vec3 qn = normalize(on0 * u0 + on1 * u1 + on2 * u2);
                float qcav = oc0 * u0 + oc1 * u1 + oc2 * u2;

                int32_t bestCt = -1;
                float bestDistSq = 1e30f;
                float bestL0 = 1.0f, bestL1 = 0.0f, bestL2 = 0.0f;

                int32_t fbCt = -1;
                float fbDistSq = 1e30f;
                float fbL0 = 1.0f, fbL1 = 0.0f, fbL2 = 0.0f;

                auto testCoarse = [&](uint32_t ci) {
                    const CoarseTri& ct = coarseTris[ci];
                    float dx = (qp.x < ct.minX) ? (ct.minX - qp.x) : ((qp.x > ct.maxX) ? (qp.x - ct.maxX) : 0.0f);
                    float dy = (qp.y < ct.minY) ? (ct.minY - qp.y) : ((qp.y > ct.maxY) ? (qp.y - ct.maxY) : 0.0f);
                    float dz = (qp.z < ct.minZ) ? (ct.minZ - qp.z) : ((qp.z > ct.maxZ) ? (qp.z - ct.maxZ) : 0.0f);
                    float lb = dx * dx + dy * dy + dz * dz;
                    if (lb >= bestDistSq && (bestCt >= 0 || lb >= fbDistSq)) return;
                    float l0, l1, l2;
                    Vec3 cp = closestPointOnTriangleBary(qp, ct.p0, ct.p1, ct.p2, l0, l1, l2);
                    float d2 = lengthSq(qp - cp);
                    if (dot(ct.fn, ot.fn) >= 0.05f) {
                        if (d2 < bestDistSq) {
                            bestDistSq = d2; bestCt = static_cast<int32_t>(ci);
                            bestL0 = l0; bestL1 = l1; bestL2 = l2;
                        }
                    } else if (d2 < fbDistSq) {
                        fbDistSq = d2; fbCt = static_cast<int32_t>(ci);
                        fbL0 = l0; fbL1 = l1; fbL2 = l2;
                    }
                };

                for (uint32_t ci : seedCoarse) testCoarse(ci);
                if (bestDistSq > 1e-12f) {
                    for (uint32_t ci = 0; ci < nCoarse; ++ci) testCoarse(ci);
                }

                if (bestCt < 0) {
                    bestCt = fbCt;
                    bestL0 = fbL0; bestL1 = fbL1; bestL2 = fbL2;
                }
                if (bestCt < 0) continue;

                const CoarseTri& ct = coarseTris[static_cast<uint32_t>(bestCt)];
                const float lam[3] = {bestL0, bestL1, bestL2};
                double lockNx = 0.0, lockNy = 0.0, lockNz = 0.0, lockCav = 0.0;
                for (int k = 0; k < 3; ++k) {
                    uint32_t vk = ct.v[k];
                    if (vertToFree[vk] < 0) {
                        double lk = static_cast<double>(lam[k]);
                        lockNx += lk * verts[vk].normal.x;
                        lockNy += lk * verts[vk].normal.y;
                        lockNz += lk * verts[vk].normal.z;
                        if (!hasUvs) lockCav += lk * verts[vk].cavity;
                    }
                }
                double tNx = static_cast<double>(qn.x) - lockNx;
                double tNy = static_cast<double>(qn.y) - lockNy;
                double tNz = static_cast<double>(qn.z) - lockNz;
                double tCav = static_cast<double>(qcav) - lockCav;

                for (int a = 0; a < 3; ++a) {
                    int32_t fa = vertToFree[ct.v[a]];
                    if (fa < 0) continue;
                    double la = static_cast<double>(lam[a]);
                    double wla = qw * la;
                    uint32_t fua = static_cast<uint32_t>(fa);
                    diag[fua] += wla * la;
                    rhsNx[fua] += wla * tNx;
                    rhsNy[fua] += wla * tNy;
                    rhsNz[fua] += wla * tNz;
                    if (!hasUvs) rhsCav[fua] += wla * tCav;
                    for (int b = 0; b < 3; ++b) {
                        if (b == a) continue;
                        int32_t fb = vertToFree[ct.v[b]];
                        if (fb < 0) continue;
                        addOff(fua, static_cast<uint32_t>(fb), wla * static_cast<double>(lam[b]));
                    }
                }
            }
        }

        // Pure consistent FEM mass matrix (0% lumping) + mild Tikhonov regularization:
        // Preserves maximum local shading contrast (SSIM) & peak PSNR without Gibbs ringing!
        double sumDiag = 0.0;
        for (uint32_t i = 0; i < nFree; ++i) sumDiag += diag[i];
        double avgDiag = sumDiag / std::max(1.0, static_cast<double>(nFree));

        std::vector<double> solNx(nFree), solNy(nFree), solNz(nFree);
        std::vector<double> solCav(hasUvs ? 0 : nFree);
        for (uint32_t i = 0; i < nFree; ++i) {
            uint32_t lv = freeToVert[i];
            solNx[i] = verts[lv].normal.x;
            solNy[i] = verts[lv].normal.y;
            solNz[i] = verts[lv].normal.z;
            if (!hasUvs) solCav[i] = verts[lv].cavity;
            double reg = std::max(diag[i] * 0.015, avgDiag * 0.003) + 1e-12;
            diag[i] += reg;
            rhsNx[i] += reg * solNx[i];
            rhsNy[i] += reg * solNy[i];
            rhsNz[i] += reg * solNz[i];
            if (!hasUvs) rhsCav[i] += reg * solCav[i];
        }

        // 20-iteration Gauss-Seidel solve on sparse SPD vertex mass matrix (converges to <1e-6)
        for (int iter = 0; iter < 20; ++iter) {
            for (uint32_t i = 0; i < nFree; ++i) {
                double sx = rhsNx[i], sy = rhsNy[i], sz = rhsNz[i];
                double sc = hasUvs ? 0.0 : rhsCav[i];
                for (const auto& kv : offDiag[i]) {
                    uint32_t j = kv.first;
                    double w = kv.second;
                    sx -= w * solNx[j];
                    sy -= w * solNy[j];
                    sz -= w * solNz[j];
                    if (!hasUvs) sc -= w * solCav[j];
                }
                double invD = 1.0 / diag[i];
                solNx[i] = sx * invD;
                solNy[i] = sy * invD;
                solNz[i] = sz * invD;
                if (!hasUvs) solCav[i] = std::clamp(sc * invD, 0.0, 1.0);
            }
        }

        // Guard only against extreme inverted normals while preserving exact S^2 x [0,1] L2-optimal attributes!
        std::vector<Vec3> geomNormalSum(nv, {0.0f, 0.0f, 0.0f});
        for (const CoarseTri& ct : coarseTris) {
            Vec3 fn = cross(ct.p1 - ct.p0, ct.p2 - ct.p0);
            geomNormalSum[ct.v[0]] += fn;
            geomNormalSum[ct.v[1]] += fn;
            geomNormalSum[ct.v[2]] += fn;
        }
        for (uint32_t i = 0; i < nFree; ++i) {
            uint32_t lv = freeToVert[i];
            Vec3 fittedN{static_cast<float>(solNx[i]), static_cast<float>(solNy[i]), static_cast<float>(solNz[i])};
            if (lengthSq(fittedN) > 1e-8f) {
                fittedN = normalize(fittedN);
            } else {
                fittedN = verts[lv].normal;
            }
            float gLen = length(geomNormalSum[lv]);
            if (gLen > 1e-12f) {
                Vec3 gn = geomNormalSum[lv] / gLen;
                if (dot(fittedN, gn) < 0.0f) {
                    fittedN = normalize(fittedN * 0.65f + gn * 0.35f);
                }
            }
            verts[lv].normal = fittedN;
            if (!hasUvs) {
                verts[lv].cavity = std::clamp(static_cast<float>(solCav[i]), 0.0f, 1.0f);
            }
            verts[lv].globalId = INVALID_IDX; // emit dedicated level-(L+1) fitted vertex without mutating level L
        }
    }

    // 5. Emit surviving triangles & newly created vertices
    std::vector<uint32_t> outVertHandle(nv, INVALID_IDX);
    out.triVerts.reserve(aliveTris * 3);

    for (uint32_t t = 0; t < inTris; ++t) {
        if (!tris[t].alive) continue;
        uint32_t a = tris[t].v[0], b = tris[t].v[1], c = tris[t].v[2];
        if (a == b || b == c || c == a) continue;
        uint32_t idx[3] = {a, b, c};
        for (int k = 0; k < 3; ++k) {
            uint32_t lv = idx[k];
            if (outVertHandle[lv] == INVALID_IDX) {
                if (verts[lv].globalId != INVALID_IDX) {
                    outVertHandle[lv] = verts[lv].globalId;
                } else {
                    uint32_t newIdx = static_cast<uint32_t>(out.newVerts.size());
                    out.newVerts.push_back({verts[lv].pos, verts[lv].normal, verts[lv].uv, verts[lv].cavity});
                    outVertHandle[lv] = NEW_VERT_FLAG | newIdx;
                }
            }
            out.triVerts.push_back(outVertHandle[lv]);
        }
    }

    out.localError = static_cast<float>(maxCollapseWorldErr);
    return out;
}

// Group adjacent clusters at level L into balanced Cluster Groups targeting ~512 triangles/group
// (max 8 clusters/group) maximizing shared internal edges so QEM unlocks maximum boundary edges.
inline std::vector<std::vector<uint32_t>> groupLevelClusters(
    const std::vector<ClusterBuild>& clusters,
    const Vec3& aabbMin,
    const Vec3& invExtent,
    uint32_t targetGroupSize = 4,
    bool allowDisconnectedLod = false
) {
    const uint32_t nc = static_cast<uint32_t>(clusters.size());
    if (nc == 0) return {};

    uint32_t totalLevelTris = 0;
    for (const auto& c : clusters) totalLevelTris += static_cast<uint32_t>(c.localIndices.size() / 3);
    if (nc <= targetGroupSize + 2 || totalLevelTris <= MAX_CLUSTER_TRIS * 6u) {
        std::vector<uint32_t> all(nc);
        for (uint32_t i = 0; i < nc; ++i) all[i] = i;
        return {std::move(all)};
    }

    const uint32_t targetGroupTris = MAX_CLUSTER_TRIS * targetGroupSize;
    const uint32_t maxGroupClusters = std::max(targetGroupSize + 2u, 6u);

    // Build cluster adjacency via shared global vertices
    // Map globalVert -> clusters containing it
    std::unordered_map<uint32_t, std::vector<uint32_t>> vertClusters;
    vertClusters.reserve(nc * 64);
    for (uint32_t c = 0; c < nc; ++c) {
        for (uint32_t gv : clusters[c].globalVerts) {
            vertClusters[gv].push_back(c);
        }
    }

    std::vector<std::unordered_map<uint32_t, uint32_t>> adjMap(nc);
    for (const auto& kv : vertClusters) {
        const auto& clist = kv.second;
        if (clist.size() < 2 || clist.size() > 16) continue;
        for (size_t i = 0; i < clist.size(); ++i) {
            for (size_t j = i + 1; j < clist.size(); ++j) {
                adjMap[clist[i]][clist[j]]++;
                adjMap[clist[j]][clist[i]]++;
            }
        }
    }

    struct AdjEdge { uint32_t nbr; uint32_t weight; };
    std::vector<std::vector<AdjEdge>> adj(nc);
    for (uint32_t c = 0; c < nc; ++c) {
        adj[c].reserve(adjMap[c].size());
        for (const auto& kv : adjMap[c]) {
            adj[c].push_back({kv.first, kv.second});
        }
    }

    // Order seeds by Morton code for strong spatial coherence across groups
    std::vector<std::pair<uint32_t, uint32_t>> order(nc);
    for (uint32_t c = 0; c < nc; ++c) {
        order[c] = {morton3D(clusters[c].cullSphere.center, aabbMin, invExtent), c};
    }
    std::sort(order.begin(), order.end());

    std::vector<uint32_t> groupOf(nc, INVALID_IDX);
    std::vector<std::vector<uint32_t>> groups;
    groups.reserve((nc + targetGroupSize - 1) / targetGroupSize);

    for (const auto& item : order) {
        uint32_t seed = item.second;
        if (groupOf[seed] != INVALID_IDX) continue;

        uint32_t gid = static_cast<uint32_t>(groups.size());
        std::vector<uint32_t> g = {seed};
        groupOf[seed] = gid;
        uint32_t gTris = static_cast<uint32_t>(clusters[seed].localIndices.size() / 3);

        while (g.size() < maxGroupClusters && gTris < targetGroupTris) {
            // Find ungrouped neighbor maximizing shared vertices with current group
            std::unordered_map<uint32_t, uint32_t> candWeight;
            Vec3 groupCenter{0, 0, 0};
            for (uint32_t m : g) {
                groupCenter += clusters[m].cullSphere.center;
                for (const auto& e : adj[m]) {
                    if (groupOf[e.nbr] == INVALID_IDX) {
                        candWeight[e.nbr] += e.weight;
                    }
                }
            }
            if (candWeight.empty()) break;
            groupCenter = groupCenter / static_cast<float>(g.size());

            uint32_t bestNbr = INVALID_IDX;
            float bestScore = -1e30f;
            for (const auto& kv : candWeight) {
                uint32_t cand = kv.first;
                float dist = length(clusters[cand].cullSphere.center - groupCenter);
                float score = static_cast<float>(kv.second) * 4.0f - dist * 0.5f;
                if (score > bestScore) {
                    bestScore = score;
                    bestNbr = cand;
                }
            }
            if (bestNbr == INVALID_IDX) break;
            groupOf[bestNbr] = gid;
            g.push_back(bestNbr);
            gTris += static_cast<uint32_t>(clusters[bestNbr].localIndices.size() / 3);
        }

        groups.push_back(std::move(g));
    }

    // Absorb stranded singleton groups into best adjacent group (up to size maxGroupClusters + 2)
    for (uint32_t gid = 0; gid < groups.size(); ++gid) {
        if (groups[gid].size() != 1) continue;
        uint32_t c = groups[gid][0];
        uint32_t bestDst = INVALID_IDX;
        uint32_t bestW = 0;
        for (const auto& e : adj[c]) {
            uint32_t dstG = groupOf[e.nbr];
            if (dstG == gid || dstG == INVALID_IDX) continue;
            if (groups[dstG].size() >= maxGroupClusters + 2) continue;
            if (e.weight > bestW) {
                bestW = e.weight;
                bestDst = dstG;
            }
        }
        if (bestDst != INVALID_IDX) {
            groups[bestDst].push_back(c);
            groupOf[c] = bestDst;
            groups[gid].clear();
        }
    }

    // Remove emptied groups
    std::vector<std::vector<uint32_t>> compactGroups;
    compactGroups.reserve(groups.size());
    if (!allowDisconnectedLod) {
        for (auto& g : groups) {
            if (!g.empty()) compactGroups.push_back(std::move(g));
        }
        return compactGroups;
    }

    // Spatial Morton-order batching for stranded disconnected small groups (e.g., 3D needle foliage & planks)
    std::vector<uint32_t> pending;
    uint32_t pendingTris = 0;
    for (auto& g : groups) {
        if (g.empty()) continue;
        uint32_t gTris = 0;
        for (uint32_t c : g) gTris += static_cast<uint32_t>(clusters[c].localIndices.size() / 3);
        if (g.size() >= targetGroupSize || gTris >= targetGroupTris) {
            compactGroups.push_back(std::move(g));
            continue;
        }
        if (!pending.empty() && (pending.size() + g.size() > maxGroupClusters || pendingTris + gTris > targetGroupTris)) {
            compactGroups.push_back(std::move(pending));
            pending.clear();
            pendingTris = 0;
        }
        for (uint32_t c : g) pending.push_back(c);
        pendingTris += gTris;
    }
    if (!pending.empty()) compactGroups.push_back(std::move(pending));
    return compactGroups;
}

struct DagBuildStats {
    uint32_t sourceTris = 0;
    uint32_t sourceVerts = 0;
    uint32_t totalDagClusters = 0;
    uint32_t totalDagTris = 0;
    uint32_t totalPages = 0;
    uint32_t rootPageCount = 1;
    uint32_t maxLodLevel = 0;
    uint64_t fileBytes = 0;
};

// Build full watertight Cluster DAG from SourceMesh and write `.vgm` binary file
inline DagBuildStats buildAndWriteVgm(
    SourceMesh mesh,
    const std::string& outPath,
    uint32_t maxPageBytes = DEFAULT_MAX_PAGE_BYTES,
    uint32_t headerFlags = 0u,
    bool allowDisconnectedLod = false
) {
    const bool hasUvs = mesh.hasUvs && (mesh.uvs.size() == mesh.positions.size());
    headerFlags |= VGM_FLAG_BITPACKED;
    if (hasUvs) {
        headerFlags |= VGM_FLAG_HAS_UVS;
    }

    DagBuildStats stats;
    stats.sourceTris = static_cast<uint32_t>(mesh.indices.size() / 3);
    stats.sourceVerts = static_cast<uint32_t>(mesh.positions.size());

    // 1. Compute global AABB & snap ALL source positions onto the 21-bit global quantization grid
    //    right at the start so every LOD-0 vertex and every ancestor boundary vertex match bit-for-bit!
    Vec3 aabbMin{1e30f, 1e30f, 1e30f}, aabbMax{-1e30f, -1e30f, -1e30f};
    for (const Vec3& p : mesh.positions) {
        aabbMin.x = std::min(aabbMin.x, p.x); aabbMin.y = std::min(aabbMin.y, p.y); aabbMin.z = std::min(aabbMin.z, p.z);
        aabbMax.x = std::max(aabbMax.x, p.x); aabbMax.y = std::max(aabbMax.y, p.y); aabbMax.z = std::max(aabbMax.z, p.z);
    }
    // Slight 0.1% AABB padding prevents any boundary clamping
    Vec3 pad = (aabbMax - aabbMin) * 0.001f + Vec3{1e-4f, 1e-4f, 1e-4f};
    aabbMin -= pad;
    aabbMax += pad;

    const float maxExt = std::max({aabbMax.x - aabbMin.x, aabbMax.y - aabbMin.y, aabbMax.z - aabbMin.z});
    // Adaptive global integer lattice: 14-bit (0.2-0.5mm, <0.1px macro) for assets <= 100m,
    // 15-bit (~7cm on 2.4km LiDAR) for km-scale open worlds! 100% zero cracks across all LODs!
    const uint32_t posBits = (maxExt > 100.0f) ? 15u : 14u;
    headerFlags |= ((posBits & 0x1Fu) << 8);

    QuantGrid quantGrid;
    quantGrid.init(aabbMin, aabbMax, posBits);

    #pragma omp parallel for schedule(static)
    for (size_t i = 0; i < mesh.positions.size(); ++i) {
        mesh.positions[i] = quantGrid.snap(mesh.positions[i]);
    }

    // 2. Partition LOD 0 into compact meshlet clusters
    std::cout << "  [1/4] Partitioning " << stats.sourceTris << " triangles into LOD-0 clusters..." << std::flush;
    std::vector<std::vector<ClusterBuild>> levels;
    auto lod0 = partitionIntoClusters(mesh.positions, mesh.indices, MAX_CLUSTER_TRIS, MAX_CLUSTER_VERTS, 0);
    for (auto& cl : lod0) {
        cl.ownError = -1.0f;
        cl.ownSphere = cl.cullSphere;
        cl.childGroupId = INVALID_IDX;
    }
    std::cout << " " << lod0.size() << " clusters.\n";
    levels.push_back(std::move(lod0));

    // Track global group IDs across all levels (group g maps C(g) at level L -> P(g) at level L+1)
    struct GroupRecord {
        uint32_t childLevel;
        std::vector<uint32_t> childLocalIds;
        Sphere groupSphere;
        float groupError;
    };
    std::vector<GroupRecord> allGroups;

    // 3. Bottom-up alternating-boundary Cluster DAG construction
    std::cout << "  [2/4] Building watertight Cluster DAG levels...\n";
    uint32_t curLod = 0;
    while (levels[curLod].size() > 1) {
        auto& curClusters = levels[curLod];
        const uint32_t nc = static_cast<uint32_t>(curClusters.size());

        // Partition clusters at curLod into groups of ~6 (reduces locked boundary vertex ratio by ~20%
        // so LOD-1 interior triangles stay far more uniform & higher-fidelity!)
        uint32_t targetG = (nc <= 10) ? nc : 8u;
        auto localGroups = groupLevelClusters(curClusters, quantGrid.minB, quantGrid.invExtent, targetG, allowDisconnectedLod);
        const uint32_t ng = static_cast<uint32_t>(localGroups.size());

        // Assign groupId to each cluster in curClusters and detect ALL exterior boundary vertices
        std::vector<uint32_t> vertFirstGroup(mesh.positions.size(), INVALID_IDX);
        std::vector<uint8_t> vertLocked(mesh.positions.size(), 0u);

        for (uint32_t lg = 0; lg < ng; ++lg) {
            for (uint32_t cid : localGroups[lg]) {
                for (uint32_t gv : curClusters[cid].globalVerts) {
                    if (vertFirstGroup[gv] == INVALID_IDX) {
                        vertFirstGroup[gv] = lg;
                    } else if (vertFirstGroup[gv] != lg) {
                        vertLocked[gv] = 1u; // shared across two distinct groups -> LOCKED!
                    }
                }
            }
        }

        // Parallel boundary-locked QEM simplification across all groups at this level
        std::vector<SimplifiedGroupOutput> groupOuts(ng);
        const bool isFinalRootMerge = (ng == 1);

        #pragma omp parallel for schedule(dynamic, 4)
        for (uint32_t lg = 0; lg < ng; ++lg) {
            std::vector<uint32_t> mergedTris;
            uint32_t totalInTris = 0;
            for (uint32_t cid : localGroups[lg]) {
                totalInTris += static_cast<uint32_t>(curClusters[cid].localIndices.size() / 3);
            }
            mergedTris.reserve(totalInTris * 3);
            for (uint32_t cid : localGroups[lg]) {
                const auto& cl = curClusters[cid];
                for (uint8_t li : cl.localIndices) {
                    mergedTris.push_back(cl.globalVerts[li]);
                }
            }
            uint32_t targetTris = isFinalRootMerge
                ? std::min(MAX_CLUSTER_TRIS, std::max(64u, totalInTris / 2))
                : std::max(32u, totalInTris / 2);

            groupOuts[lg] = simplifyGroupBoundaryLocked(
                mesh.positions, mesh.normals, mesh.uvs, hasUvs, mesh.cavity,
                mergedTris, vertLocked, quantGrid, targetTris, allowDisconnectedLod
            );
        }

        // Merge newly created vertices deterministically into global mesh vertex arrays
        std::vector<uint32_t> newVertBaseOffset(ng, 0u);
        uint32_t totalNewVerts = 0;
        for (uint32_t lg = 0; lg < ng; ++lg) {
            newVertBaseOffset[lg] = static_cast<uint32_t>(mesh.positions.size()) + totalNewVerts;
            totalNewVerts += static_cast<uint32_t>(groupOuts[lg].newVerts.size());
        }
        mesh.positions.reserve(mesh.positions.size() + totalNewVerts);
        mesh.normals.reserve(mesh.normals.size() + totalNewVerts);
        if (hasUvs) mesh.uvs.reserve(mesh.uvs.size() + totalNewVerts);
        mesh.cavity.reserve(mesh.cavity.size() + totalNewVerts);
        for (uint32_t lg = 0; lg < ng; ++lg) {
            for (const auto& nv : groupOuts[lg].newVerts) {
                mesh.positions.push_back(nv.pos);
                mesh.normals.push_back(nv.normal);
                if (hasUvs) mesh.uvs.push_back(nv.uv);
                mesh.cavity.push_back(nv.cavity);
            }
        }

        // Remap NEW_VERT_FLAG indices to real global vertex IDs and re-partition each group into parent clusters
        std::vector<std::vector<ClusterBuild>> perGroupParents(ng);
        std::vector<Sphere> perGroupSphere(ng);
        std::vector<float> perGroupError(ng, 0.0f);

        #pragma omp parallel for schedule(dynamic, 4)
        for (uint32_t lg = 0; lg < ng; ++lg) {
            auto& tris = groupOuts[lg].triVerts;
            uint32_t baseOff = newVertBaseOffset[lg];
            for (uint32_t& id : tris) {
                if (id & NEW_VERT_FLAG) {
                    id = baseOff + (id & ~NEW_VERT_FLAG);
                }
            }

            auto parents = partitionIntoClusters(
                mesh.positions, tris, MAX_CLUSTER_TRIS, MAX_CLUSTER_VERTS, curLod + 1
            );

            // Compute monotonic group error & enclosing sphere over ALL children and parents
            float maxChildOwnErr = 0.0f;
            std::vector<Sphere> toEnclose;
            toEnclose.reserve(localGroups[lg].size() + parents.size());
            for (uint32_t cid : localGroups[lg]) {
                maxChildOwnErr = std::max(maxChildOwnErr, std::max(0.0f, curClusters[cid].ownError));
                toEnclose.push_back(curClusters[cid].ownSphere);
            }
            for (const auto& p : parents) {
                toEnclose.push_back(p.cullSphere);
            }

            float gErr = std::max(
                maxChildOwnErr + groupOuts[lg].localError,
                maxChildOwnErr * 1.005f + 1e-5f
            );
            perGroupError[lg] = gErr;
            perGroupSphere[lg] = mergeSpheres(toEnclose);
            perGroupParents[lg] = std::move(parents);
        }

        // Record groups & build next level
        std::vector<ClusterBuild> nextLevel;
        nextLevel.reserve(nc / 2 + 16);
        uint32_t nextTris = 0;

        for (uint32_t lg = 0; lg < ng; ++lg) {
            uint32_t globalGid = static_cast<uint32_t>(allGroups.size());
            allGroups.push_back({curLod, localGroups[lg], perGroupSphere[lg], perGroupError[lg]});

            for (uint32_t cid : localGroups[lg]) {
                curClusters[cid].groupId = globalGid;
                curClusters[cid].parentError = perGroupError[lg];
                curClusters[cid].parentSphere = perGroupSphere[lg];
            }
            for (auto& p : perGroupParents[lg]) {
                p.ownError = perGroupError[lg];
                p.ownSphere = perGroupSphere[lg];
                p.childGroupId = globalGid;
                nextTris += static_cast<uint32_t>(p.localIndices.size() / 3);
                nextLevel.push_back(std::move(p));
            }
        }

        std::cout << "        LOD " << std::setw(2) << (curLod + 1)
                  << ": " << std::setw(6) << nextLevel.size() << " clusters, "
                  << std::setw(8) << nextTris << " tris (from " << ng << " groups)\n";

        // Safety stop if simplification stalled completely
        if (nextLevel.size() >= curClusters.size()) {
            std::cout << "        Stopping DAG growth (convergence reached at " << nextLevel.size() << " clusters).\n";
            // Undo parent assignments on curClusters so curClusters becomes root
            for (auto& cl : curClusters) {
                cl.parentError = 1e30f;
                cl.parentSphere = cl.cullSphere;
            }
            break;
        }

        levels.push_back(std::move(nextLevel));
        curLod++;
    }

    // Mark top-level clusters as roots (never merge further)
    const uint32_t maxLod = static_cast<uint32_t>(levels.size() - 1);
    const uint32_t rootGroupId = static_cast<uint32_t>(allGroups.size());
    const uint32_t totalGroups = rootGroupId + 1u;
    for (auto& cl : levels[maxLod]) {
        cl.parentError = 1e30f;
        cl.parentSphere = cl.cullSphere;
        cl.groupId = rootGroupId;
    }

    // 3b. Optimize EVERY cluster in parallel into Edgebreaker active-frontier strip order (smaller GPU triDeltaBits
    //     AND 2.5x tighter connectivity!) & compute exact O(1) GPU bit-pack layout!
    struct ClusterBitPackInfo {
        uint32_t h0 = 0;
        uint32_t h1 = 0;
        uint32_t h2 = 0;
        uint32_t decodedWords = 0;
        std::vector<uint8_t> ebCodes;
        std::vector<uint8_t> ebExtra;
    };
    std::vector<std::vector<ClusterBitPackInfo>> levelPackInfo(levels.size());

    const uint32_t norBits = 8u;
    const uint32_t cavBits = hasUvs ? 0u : 6u;
    const uint32_t hdrWordsPerCluster = hasUvs ? 5u : 3u;
    const uint32_t pos15Flag = (quantGrid.posBits == 15u) ? 0x80000000u : 0u;

    for (uint32_t lod = 0; lod <= maxLod; ++lod) {
        auto& curL = levels[lod];
        levelPackInfo[lod].resize(curL.size());

        #pragma omp parallel for schedule(dynamic, 16)
        for (size_t ci = 0; ci < curL.size(); ++ci) {
            ClusterBuild& cl = curL[ci];
            const uint32_t nv = static_cast<uint32_t>(cl.globalVerts.size());
            const uint32_t nt = static_cast<uint32_t>(cl.localIndices.size() / 3);

            // 1. Active-Frontier Edgebreaker (0=C, 1=L, 2=R, 3=E, 4=S, 5=B; implicit Restart when ringLive==0):
            //    Reorders vertices & triangles into tight concentric right-hand strips -> -12% to -17% GPU triBits
            //    and ~1.85-2.15 bits/tri connectivity!
            std::vector<int16_t> heTri(nv * nv, -1);
            std::vector<int16_t> heOpp(nv * nv, -1);
            for (uint32_t t = 0; t < nt; ++t) {
                uint32_t a = cl.localIndices[t * 3 + 0];
                uint32_t b = cl.localIndices[t * 3 + 1];
                uint32_t c = cl.localIndices[t * 3 + 2];
                if (heTri[a * nv + b] < 0) { heTri[a * nv + b] = static_cast<int16_t>(t); heOpp[a * nv + b] = static_cast<int16_t>(c); }
                if (heTri[b * nv + c] < 0) { heTri[b * nv + c] = static_cast<int16_t>(t); heOpp[b * nv + c] = static_cast<int16_t>(a); }
                if (heTri[c * nv + a] < 0) { heTri[c * nv + a] = static_cast<int16_t>(t); heOpp[c * nv + a] = static_cast<int16_t>(b); }
            }

            // Pick an interior seed triangle (with >= 2 adjacent manifold neighbors & 3 distinct verts) to minimize early B hits!
            uint32_t firstSeed = 0;
            int bestAdj = -1;
            for (uint32_t t = 0; t < nt; ++t) {
                uint32_t a = cl.localIndices[t * 3 + 0];
                uint32_t b = cl.localIndices[t * 3 + 1];
                uint32_t c = cl.localIndices[t * 3 + 2];
                if (a == b || b == c || c == a) continue;
                int adj = (heTri[b * nv + a] >= 0 ? 1 : 0) + (heTri[c * nv + b] >= 0 ? 1 : 0) + (heTri[a * nv + c] >= 0 ? 1 : 0);
                if (adj > bestAdj) {
                    bestAdj = adj;
                    firstSeed = t;
                    if (adj == 3) break;
                }
            }

            struct EbEdge {
                uint8_t u, v;
                int16_t prev, next;
                uint8_t dead;
            };
            EbEdge edges[512];
            int16_t edgeCount = 0;
            auto addEdge = [&](uint8_t u, uint8_t v) -> int16_t {
                int16_t id = edgeCount++;
                edges[id] = {u, v, -1, -1, 0};
                return id;
            };

            std::vector<uint8_t> triUsed(nt, 0u);
            std::vector<int16_t> oldToNew(nv, -1);
            std::vector<uint32_t> newGlobalVerts;
            newGlobalVerts.reserve(nv);
            std::vector<uint8_t> newLocalIndices(nt * 3);
            std::vector<uint8_t> ebCodes;
            std::vector<uint8_t> ebExtra;
            ebCodes.reserve(nt * 2);
            ebExtra.reserve(16);

            uint32_t hwm = 0;
            uint32_t outT = 0;
            uint32_t maxTriDelta = 1u;
            uint32_t seedCursor = 0;
            bool usedFirst = false;

            auto emitTri = [&](uint8_t n0, uint8_t n1, uint8_t n2) {
                newLocalIndices[outT * 3 + 0] = n0;
                newLocalIndices[outT * 3 + 1] = n1;
                newLocalIndices[outT * 3 + 2] = n2;
                outT++;
                uint32_t v0 = n0, v1 = n1, v2 = n2;
                if (n1 < v0 && n1 <= n2) { v0 = n1; v1 = n2; v2 = n0; }
                else if (n2 < v0 && n2 < n1) { v0 = n2; v1 = n0; v2 = n1; }
                maxTriDelta = std::max(maxTriDelta, std::max(v1 - v0, v2 - v0));
            };

            auto mapVertNew = [&](uint8_t ov, bool emitExtra) -> uint8_t {
                if (oldToNew[ov] < 0) {
                    if (emitExtra) ebExtra.push_back(0u);
                    oldToNew[ov] = static_cast<int16_t>(hwm);
                    newGlobalVerts.push_back(cl.globalVerts[ov]);
                    hwm++;
                } else if (emitExtra) {
                    ebExtra.push_back(static_cast<uint8_t>(hwm - static_cast<uint32_t>(oldToNew[ov])));
                }
                return static_cast<uint8_t>(oldToNew[ov]);
            };

            while (outT < nt) {
                uint32_t seed = 0;
                if (!usedFirst) {
                    seed = firstSeed;
                    usedFirst = true;
                } else {
                    while (seedCursor < nt && triUsed[seedCursor]) seedCursor++;
                    if (seedCursor >= nt) break;
                    seed = seedCursor;
                }
                triUsed[seed] = 1u;
                uint8_t a0 = cl.localIndices[seed * 3 + 0];
                uint8_t b0 = cl.localIndices[seed * 3 + 1];
                uint8_t c0 = cl.localIndices[seed * 3 + 2];
                // First triangle of cluster is ALWAYS implicit (0, 1, 2) with 0 ebCodes and 0 ebExtra bytes!
                bool isSubsequentRestart = (outT > 0);
                uint8_t na = mapVertNew(a0, isSubsequentRestart);
                uint8_t nb = mapVertNew(b0, isSubsequentRestart);
                uint8_t nc = mapVertNew(c0, isSubsequentRestart);
                emitTri(na, nb, nc);
                if (outT == nt) break;

                // Map new->old for heTri lookup during ring expansion
                uint8_t newToOld[256];
                for (uint32_t ov = 0; ov < nv; ++ov) {
                    if (oldToNew[ov] >= 0) newToOld[oldToNew[ov]] = static_cast<uint8_t>(ov);
                }

                edgeCount = 0;
                int16_t e0 = addEdge(na, nb);
                int16_t e1 = addEdge(nb, nc);
                int16_t e2 = addEdge(nc, na);
                edges[e0].next = e1; edges[e1].prev = e0;
                edges[e1].next = e2; edges[e2].prev = e1;
                edges[e2].next = e0; edges[e0].prev = e2;
                int16_t g = e1;
                int32_t ringLive = 3;

                while (ringLive > 0 && outT < nt) {
                    EbEdge& eg = edges[g];
                    uint8_t ou = newToOld[eg.u];
                    uint8_t ov = newToOld[eg.v];
                    int16_t t2 = heTri[ov * nv + ou];
                    if (t2 < 0 || triUsed[t2]) {
                        ebCodes.push_back(5u); // B: boundary / dead gate
                        eg.dead = 1u;
                        ringLive--;
                        int16_t nxt = eg.next;
                        edges[eg.prev].next = nxt;
                        edges[nxt].prev = eg.prev;
                        g = nxt;
                        continue;
                    }
                    uint8_t ow = static_cast<uint8_t>(heOpp[ov * nv + ou]);
                    triUsed[t2] = 1u;

                    if (oldToNew[ow] < 0) {
                        ebCodes.push_back(0u); // C: new vertex
                        uint8_t nw = static_cast<uint8_t>(hwm);
                        oldToNew[ow] = static_cast<int16_t>(nw);
                        newToOld[nw] = ow;
                        newGlobalVerts.push_back(cl.globalVerts[ow]);
                        hwm++;
                        emitTri(eg.v, eg.u, nw);
                        int16_t eL = addEdge(eg.u, nw);
                        int16_t eR = addEdge(nw, eg.v);
                        eg.dead = 1u;
                        ringLive += 1;
                        if (ringLive == 2) {
                            edges[eL].prev = eR; edges[eL].next = eR;
                            edges[eR].prev = eL; edges[eR].next = eL;
                        } else {
                            int16_t ep = eg.prev, en = eg.next;
                            edges[eL].prev = ep; edges[ep].next = eL;
                            edges[eL].next = eR; edges[eR].prev = eL;
                            edges[eR].next = en; edges[en].prev = eR;
                        }
                        g = eR;
                    } else {
                        uint8_t nw = static_cast<uint8_t>(oldToNew[ow]);
                        EbEdge& pE = edges[eg.prev];
                        EbEdge& nE = edges[eg.next];
                        bool matchL = (ringLive >= 2) && (pE.v == eg.u) && (pE.u == nw);
                        bool matchR = (ringLive >= 2) && (nE.u == eg.v) && (nE.v == nw);

                        if (matchL && matchR && ringLive >= 3) {
                            ebCodes.push_back(3u); // E: close 3 edges
                            emitTri(eg.v, eg.u, nw);
                            eg.dead = 1u; pE.dead = 1u; nE.dead = 1u;
                            ringLive -= 3;
                            if (ringLive > 0) {
                                int16_t pp = pE.prev, nn = nE.next;
                                edges[pp].next = nn;
                                edges[nn].prev = pp;
                                g = nn;
                            }
                        } else if (matchL) {
                            ebCodes.push_back(1u); // L: close left edge
                            emitTri(eg.v, eg.u, nw);
                            int16_t eR = addEdge(nw, eg.v);
                            eg.dead = 1u; pE.dead = 1u;
                            ringLive -= 1;
                            if (ringLive == 1) {
                                edges[eR].prev = eR; edges[eR].next = eR;
                            } else {
                                int16_t pp = pE.prev, en = eg.next;
                                edges[eR].prev = pp; edges[pp].next = eR;
                                edges[eR].next = en; edges[en].prev = eR;
                            }
                            g = eR;
                        } else if (matchR) {
                            ebCodes.push_back(2u); // R: close right edge
                            emitTri(eg.v, eg.u, nw);
                            int16_t eL = addEdge(eg.u, nw);
                            eg.dead = 1u; nE.dead = 1u;
                            ringLive -= 1;
                            if (ringLive == 1) {
                                edges[eL].prev = eL; edges[eL].next = eL;
                            } else {
                                int16_t ep = eg.prev, nn = nE.next;
                                edges[eL].prev = ep; edges[ep].next = eL;
                                edges[eL].next = nn; edges[nn].prev = eL;
                            }
                            g = eL;
                        } else {
                            ebCodes.push_back(4u); // S: split / existing non-adjacent vertex
                            ebExtra.push_back(static_cast<uint8_t>(hwm - nw));
                            emitTri(eg.v, eg.u, nw);
                            int16_t eL = addEdge(eg.u, nw);
                            int16_t eR = addEdge(nw, eg.v);
                            eg.dead = 1u;
                            ringLive += 1;
                            if (ringLive == 2) {
                                edges[eL].prev = eR; edges[eL].next = eR;
                                edges[eR].prev = eL; edges[eR].next = eL;
                            } else {
                                int16_t ep = eg.prev, en = eg.next;
                                edges[eL].prev = ep; edges[ep].next = eL;
                                edges[eL].next = eR; edges[eR].prev = eL;
                                edges[eR].next = en; edges[en].prev = eR;
                            }
                            g = eR;
                        }
                    }
                }
            }
            for (uint32_t v = 0; v < nv; ++v) {
                if (oldToNew[v] < 0) {
                    oldToNew[v] = static_cast<int16_t>(newGlobalVerts.size());
                    newGlobalVerts.push_back(cl.globalVerts[v]);
                }
            }
            cl.globalVerts = std::move(newGlobalVerts);
            cl.localIndices = std::move(newLocalIndices);

            // 2. Compute exact per-cluster variable bit-widths on the shared adaptive global lattice!
            uint32_t minX = quantGrid.posMax, minY = quantGrid.posMax, minZ = quantGrid.posMax;
            uint32_t maxX = 0, maxY = 0, maxZ = 0;
            uint32_t minU = 65535u, maxU = 0u, minV = 65535u, maxV = 0u;
            for (uint32_t gv : cl.globalVerts) {
                uint32_t gx, gy, gz;
                quantGrid.quantize(mesh.positions[gv], gx, gy, gz);
                minX = std::min(minX, gx); maxX = std::max(maxX, gx);
                minY = std::min(minY, gy); maxY = std::max(maxY, gy);
                minZ = std::min(minZ, gz); maxZ = std::max(maxZ, gz);
                if (hasUvs) {
                    uint32_t qu = quantizeUvLinear(mesh.uvs[gv].u);
                    uint32_t qv = quantizeUvLinear(mesh.uvs[gv].v);
                    minU = std::min(minU, qu); maxU = std::max(maxU, qu);
                    minV = std::min(minV, qv); maxV = std::max(maxV, qv);
                }
            }
            uint32_t bx = ceilLog2U32(maxX - minX + 1u);
            uint32_t by = ceilLog2U32(maxY - minY + 1u);
            uint32_t bz = ceilLog2U32(maxZ - minZ + 1u);
            uint32_t bu = hasUvs ? ceilLog2U32(maxU - minU + 1u) : 0u;
            uint32_t bv = hasUvs ? ceilLog2U32(maxV - minV + 1u) : 0u;
            uint32_t idxBits = std::max(1u, ceilLog2U32(nv));
            uint32_t triDeltaBits = std::max(1u, ceilLog2U32(maxTriDelta + 1u));

            uint32_t vertBits = bx + by + bz + 2u * norBits + cavBits + bu + bv;
            uint32_t triBitOff = nv * vertBits;
            uint32_t triBits = idxBits + 2u * triDeltaBits;
            uint32_t totalDataBits = triBitOff + nt * triBits;
            uint32_t dataWords = (totalDataBits + 31u) / 32u;

            ClusterBitPackInfo info{};
            info.h0 = (minX & 0xFFFFu) | ((minY & 0xFFFFu) << 16);
            info.h1 = (minZ & 0xFFFFu) | ((bx & 0x1Fu) << 16) | ((by & 0x1Fu) << 21) | ((bz & 0x1Fu) << 26) | pos15Flag;
            info.h2 = (idxBits & 0xFu) | ((triDeltaBits & 0xFu) << 4) | ((norBits & 0xFu) << 8)
                    | ((cavBits & 0xFu) << 12) | ((triBitOff & 0xFFFFu) << 16);
            info.decodedWords = hdrWordsPerCluster + dataWords;
            info.ebCodes = std::move(ebCodes);
            info.ebExtra = std::move(ebExtra);
            levelPackInfo[lod][ci] = std::move(info);
        }
    }

    auto clusterEncodedBytes = [&](uint32_t lod, uint32_t ci) -> uint32_t {
        return levelPackInfo[lod][ci].decodedWords * 4u;
    };

    // Reserve 4 bytes at end of each GPU page for a zero guard word (safe WGSL bit-reader lookahead!)
    // Keep targetStreamPageBytes fixed at 16 KB so a >16 KB pinned root page NEVER inflates streaming pages to 24-53 KB!
    const uint32_t targetStreamPageBytes = maxPageBytes;
    const uint32_t usablePageBytes = targetStreamPageBytes - 4u;

    // 4. Top-Down Spatial Parent-Affinity Page Packing + Per-Group Watertight Dependency DAG (.vgm v3)
    std::cout << "  [3/4] Packing bit-packed spatial pages & per-group DAG (maxPageBytes=" << maxPageBytes << ")...\n";

    struct PageBuild {
        uint32_t lodLevel = 0;
        std::vector<std::pair<uint32_t, uint32_t>> clusterRefs; // (lod, localClusterIdx)
        std::vector<uint32_t> groups;
        uint32_t decodedByteSize = 0;
        uint32_t clusterStart = 0;
        std::vector<uint8_t> vmz3Blob;
    };

    std::vector<PageBuild> pages;
    std::vector<uint32_t> pageOfGroup(totalGroups, INVALID_PAGE);

    // Pack as many coarse top levels as fit into Root Page 0 (always resident on client!)
    PageBuild rootPage;
    rootPage.lodLevel = maxLod;
    uint32_t rootBytes = 0;
    int32_t lowestRootLod = static_cast<int32_t>(maxLod);

    for (int32_t lod = static_cast<int32_t>(maxLod); lod >= 0; --lod) {
        uint32_t levelBytes = 0;
        for (uint32_t ci = 0; ci < levels[lod].size(); ++ci) levelBytes += clusterEncodedBytes(static_cast<uint32_t>(lod), ci);
        if (lod == static_cast<int32_t>(maxLod) || rootBytes + levelBytes <= usablePageBytes) {
            if (rootBytes + levelBytes + 4u > maxPageBytes) {
                maxPageBytes = ((rootBytes + levelBytes + 4u + 4095u) / 4096u) * 4096u;
            }
            for (uint32_t ci = 0; ci < levels[lod].size(); ++ci) {
                rootPage.clusterRefs.push_back({static_cast<uint32_t>(lod), ci});
                levels[lod][ci].pageId = 0;
                uint32_t gid = levels[lod][ci].groupId;
                if (pageOfGroup[gid] == INVALID_PAGE) {
                    pageOfGroup[gid] = 0;
                    rootPage.groups.push_back(gid);
                }
            }
            rootBytes += levelBytes;
            lowestRootLod = lod;
        } else {
            break;
        }
    }
    pages.push_back(std::move(rootPage));

    // Precompute each group's parent cluster indices at level (childLevel + 1)
    std::vector<std::vector<uint32_t>> groupParentClusters(allGroups.size());
    for (uint32_t lod = 1; lod <= maxLod; ++lod) {
        for (uint32_t ci = 0; ci < levels[lod].size(); ++ci) {
            uint32_t cg = levels[lod][ci].childGroupId;
            if (cg != INVALID_IDX) {
                groupParentClusters[cg].push_back(ci);
            }
        }
    }

    // Pack all remaining finer levels top-down by 3D spatial locality + parent-page affinity!
    for (int32_t lod = lowestRootLod - 1; lod >= 0; --lod) {
        struct GroupSortKey {
            Vec3 center;
            float radius;
            uint32_t minParentPage;
            uint32_t maxParentPage;
            uint32_t morton;
            uint32_t gid;
            uint32_t byteSize;
        };

        std::vector<GroupSortKey> sortedGroups;
        for (uint32_t gid = 0; gid < allGroups.size(); ++gid) {
            if (allGroups[gid].childLevel != static_cast<uint32_t>(lod)) continue;
            uint32_t minP = 0xFFFFFFFFu, maxP = 0;
            for (uint32_t pci : groupParentClusters[gid]) {
                uint32_t pp = levels[lod + 1][pci].pageId;
                minP = std::min(minP, pp);
                maxP = std::max(maxP, pp);
            }
            if (minP == 0xFFFFFFFFu) minP = 0;

            uint32_t gb = 0;
            for (uint32_t cid : allGroups[gid].childLocalIds) {
                gb += clusterEncodedBytes(static_cast<uint32_t>(lod), cid);
            }
            if (gb + 4u > maxPageBytes) {
                maxPageBytes = ((gb + 4u + 4095u) / 4096u) * 4096u;
            }
            uint32_t m = morton3D(allGroups[gid].groupSphere.center, quantGrid.minB, quantGrid.invExtent);
            sortedGroups.push_back({
                allGroups[gid].groupSphere.center,
                std::max(allGroups[gid].groupSphere.radius, 1e-4f),
                minP,
                maxP,
                m,
                gid,
                gb
            });
        }

        // Pure 3D Morton order preserves spatial neighborhoods across parent-page boundaries
        std::sort(sortedGroups.begin(), sortedGroups.end(), [](const GroupSortKey& a, const GroupSortKey& b) {
            if (a.morton != b.morton) return a.morton < b.morton;
            if (a.minParentPage != b.minParentPage) return a.minParentPage < b.minParentPage;
            return a.gid < b.gid;
        });

        PageBuild curPage;
        curPage.lodLevel = static_cast<uint32_t>(lod);
        uint32_t curBytes = 0;
        const uint32_t effUsable = targetStreamPageBytes - 4u;

        auto flushPage = [&]() {
            if (curPage.clusterRefs.empty()) return;
            // Order clusters inside each page by Morton-seeded greedy max-shared-vertex connectivity
            // so adjacent clusters always follow each other, maximizing VMZ8 seam-edge zippering!
            const size_t kCl = curPage.clusterRefs.size();
            std::vector<uint32_t> clMort(kCl);
            for (size_t i = 0; i < kCl; ++i) {
                const auto& r = curPage.clusterRefs[i];
                clMort[i] = morton3D(levels[r.first][r.second].cullSphere.center, quantGrid.minB, quantGrid.invExtent);
            }
            if (kCl > 1) {
                std::vector<size_t> ordIdx(kCl);
                std::iota(ordIdx.begin(), ordIdx.end(), 0);
                std::sort(ordIdx.begin(), ordIdx.end(), [&](size_t a, size_t b) {
                    if (clMort[a] != clMort[b]) return clMort[a] < clMort[b];
                    return curPage.clusterRefs[a].second < curPage.clusterRefs[b].second;
                });
                std::vector<std::pair<uint32_t, uint32_t>> ordered;
                ordered.reserve(kCl);
                std::vector<uint8_t> used(kCl, 0u);
                std::unordered_set<uint32_t> seenVerts;
                seenVerts.reserve(kCl * 80);
                auto takeCl = [&](size_t oi) {
                    used[oi] = 1u;
                    const auto ref = curPage.clusterRefs[oi];
                    ordered.push_back(ref);
                    for (uint32_t gv : levels[ref.first][ref.second].globalVerts) {
                        seenVerts.insert(gv);
                    }
                };
                takeCl(ordIdx[0]);
                for (size_t step = 1; step < kCl; ++step) {
                    size_t bestOi = ordIdx[0];
                    int bestShared = -1;
                    for (size_t idx : ordIdx) {
                        if (used[idx]) continue;
                        const auto& gvList = levels[curPage.clusterRefs[idx].first][curPage.clusterRefs[idx].second].globalVerts;
                        int shared = 0;
                        for (uint32_t gv : gvList) {
                            if (seenVerts.count(gv)) shared++;
                        }
                        if (shared > bestShared) {
                            bestShared = shared;
                            bestOi = idx;
                        }
                    }
                    takeCl(bestOi);
                }
                curPage.clusterRefs = std::move(ordered);
            }
            uint32_t pid = static_cast<uint32_t>(pages.size());
            for (const auto& ref : curPage.clusterRefs) {
                levels[ref.first][ref.second].pageId = pid;
            }
            pages.push_back(std::move(curPage));
            curPage = PageBuild{};
            curPage.lodLevel = static_cast<uint32_t>(lod);
            curBytes = 0;
        };

        std::vector<uint8_t> packed(sortedGroups.size(), 0u);
        size_t head = 0;
        while (head < sortedGroups.size()) {
            if (packed[head]) { head++; continue; }
            uint32_t targetPid = static_cast<uint32_t>(pages.size());
            uint32_t anchorMinP = sortedGroups[head].minParentPage;
            uint32_t anchorMaxP = sortedGroups[head].maxParentPage;
            Vec3 sumC{0.0f, 0.0f, 0.0f};
            float sumCnt = 0.0f;
            float maxR = sortedGroups[head].radius;

            auto addGroup = [&](size_t idx) {
                packed[idx] = 1u;
                uint32_t gid = sortedGroups[idx].gid;
                pageOfGroup[gid] = targetPid;
                curPage.groups.push_back(gid);
                for (uint32_t cid : allGroups[gid].childLocalIds) {
                    curPage.clusterRefs.push_back({static_cast<uint32_t>(lod), cid});
                }
                curBytes += sortedGroups[idx].byteSize;
                sumC.x += sortedGroups[idx].center.x;
                sumC.y += sortedGroups[idx].center.y;
                sumC.z += sortedGroups[idx].center.z;
                sumCnt += 1.0f;
                if (sortedGroups[idx].radius > maxR) maxR = sortedGroups[idx].radius;
            };

            addGroup(head);
            while (true) {
                size_t bestIdx = sortedGroups.size();
                float bestScore = 1e30f;
                const float invCnt = 1.0f / sumCnt;
                const float cx = sumC.x * invCnt;
                const float cy = sumC.y * invCnt;
                const float cz = sumC.z * invCnt;
                    const float distGateSq = (maxR * 3.5f) * (maxR * 3.5f);
                    const float farOrphanSq = (maxR * 6.0f) * (maxR * 6.0f);
                    const size_t limit = std::min(sortedGroups.size(), head + 96);
                    for (size_t j = head + 1; j < limit; ++j) {
                        if (packed[j]) continue;
                        const uint32_t gb = sortedGroups[j].byteSize;
                        if (curBytes + gb > effUsable) continue;
                        const float dx = sortedGroups[j].center.x - cx;
                        const float dy = sortedGroups[j].center.y - cy;
                        const float dz = sortedGroups[j].center.z - cz;
                        const float d2 = dx * dx + dy * dy + dz * dz;
                        const bool sharesParent =
                            sortedGroups[j].minParentPage == anchorMinP ||
                            sortedGroups[j].maxParentPage == anchorMinP ||
                            sortedGroups[j].minParentPage == anchorMaxP;
                        if (!sharesParent) {
                            if (curBytes >= (effUsable * 7u) / 10u && d2 > distGateSq) continue;
                            if (curBytes >= effUsable / 2u && d2 > farOrphanSq) continue;
                        }
                        const float score = d2 * (sharesParent ? 0.65f : 1.0f);
                        if (score < bestScore) {
                            bestScore = score;
                            bestIdx = j;
                        }
                    }
                if (bestIdx == sortedGroups.size()) break;
                addGroup(bestIdx);
            }
            flushPage();
            head++;
        }
    }

    if (pages.size() >= INVALID_PAGE) {
        throw std::runtime_error("Page count exceeded 16-bit pageId limit (65535)");
    }

    // Resolve childPageId on every cluster AND build ultra-lean per-group ParentGroup DAG!
    for (uint32_t lod = 0; lod <= maxLod; ++lod) {
        for (auto& cl : levels[lod]) {
            if (cl.childGroupId != INVALID_IDX) {
                uint32_t childPid = pageOfGroup[cl.childGroupId];
                assert(childPid != INVALID_PAGE);
                cl.childPageId = childPid;
            } else {
                cl.childPageId = INVALID_PAGE;
            }
        }
    }

    std::vector<GroupDirEntry> groupDir(totalGroups);
    std::vector<uint32_t> flatGroupDeps;
    flatGroupDeps.reserve(totalGroups * 2);

    for (uint32_t gid = 0; gid < allGroups.size(); ++gid) {
        uint32_t lod = allGroups[gid].childLevel;
        std::vector<uint32_t> pGroups;
        for (uint32_t pci : groupParentClusters[gid]) {
            pGroups.push_back(levels[lod + 1][pci].groupId);
        }
        std::sort(pGroups.begin(), pGroups.end());
        pGroups.erase(std::unique(pGroups.begin(), pGroups.end()), pGroups.end());

        groupDir[gid].pageId = pageOfGroup[gid];
        groupDir[gid].parentGroupOffset = static_cast<uint32_t>(flatGroupDeps.size());
        groupDir[gid].parentGroupCount = static_cast<uint32_t>(pGroups.size());
        groupDir[gid].lodLevel = lod;
        for (uint32_t pg : pGroups) flatGroupDeps.push_back(pg);
    }
    groupDir[rootGroupId].pageId = 0;
    groupDir[rootGroupId].parentGroupOffset = static_cast<uint32_t>(flatGroupDeps.size());
    groupDir[rootGroupId].parentGroupCount = 0;
    groupDir[rootGroupId].lodLevel = maxLod;

    // 5. Flatten ClusterMeta ordered by pageId & compute exact GPU decoded offsets
    std::vector<ClusterMeta> flatClusterMeta;
    uint32_t totalClusters = 0;
    for (const auto& p : pages) totalClusters += static_cast<uint32_t>(p.clusterRefs.size());
    flatClusterMeta.reserve(totalClusters);

    uint32_t totalDagTris = 0;
    uint64_t totalDecodedGpuBytes = 0;

    for (uint32_t pid = 0; pid < pages.size(); ++pid) {
        auto& page = pages[pid];
        page.clusterStart = static_cast<uint32_t>(flatClusterMeta.size());
        uint32_t wordCursor = 0;

        for (const auto& ref : page.clusterRefs) {
            ClusterBuild& cl = levels[ref.first][ref.second];
            const ClusterBitPackInfo& pInfo = levelPackInfo[ref.first][ref.second];
            cl.clusterDataOff = wordCursor;
            wordCursor += pInfo.decodedWords;

            uint32_t nv = static_cast<uint32_t>(cl.globalVerts.size());
            uint32_t nt = static_cast<uint32_t>(cl.localIndices.size() / 3);
            totalDagTris += nt;

            ClusterMeta meta{};
            meta.cullSphere[0] = cl.cullSphere.center.x;
            meta.cullSphere[1] = cl.cullSphere.center.y;
            meta.cullSphere[2] = cl.cullSphere.center.z;
            meta.cullSphere[3] = cl.cullSphere.radius;

            meta.ownSphere[0] = cl.ownSphere.center.x;
            meta.ownSphere[1] = cl.ownSphere.center.y;
            meta.ownSphere[2] = cl.ownSphere.center.z;
            meta.ownSphere[3] = cl.ownSphere.radius;

            meta.parentSphere[0] = cl.parentSphere.center.x;
            meta.parentSphere[1] = cl.parentSphere.center.y;
            meta.parentSphere[2] = cl.parentSphere.center.z;
            meta.parentSphere[3] = cl.parentSphere.radius;

            meta.ownError = cl.ownError;
            meta.parentError = cl.parentError;
            meta.normalConePacked = packNormalCone(cl.coneAxis, cl.coneCutoff, cl.coneValid);
            meta.pageAndChildPage = (pid & 0xFFFFu) | ((cl.childPageId & 0xFFFFu) << 16);
            meta.childGroupId = (cl.childGroupId == INVALID_IDX) ? INVALID_GROUP : cl.childGroupId;
            meta.clusterDataOff = cl.clusterDataOff;
            meta.vertCountTriCnt = (nv & 0xFFFFu) | ((nt & 0x7FFFu) << 16);
            meta.lodAndGroup = (cl.lodLevel & 0xFFu) | ((cl.groupId & 0xFFFFFFu) << 8);

            assert(meta.parentError >= meta.ownError);
            flatClusterMeta.push_back(meta);
        }

        // Append +1 trailing zero guard word for safe O(1) WGSL bit-reader lookahead!
        page.decodedByteSize = (wordCursor + 1u) * 4u;
        totalDecodedGpuBytes += page.decodedByteSize;
        if (page.decodedByteSize > maxPageBytes) {
            throw std::runtime_error("Internal error: bit-packed page exceeded maxPageBytes!");
        }
    }

    // 5b. Pre-encode EVERY page into self-contained VMZ8 19-stream Edgebreaker + Seam-Zipper wire blobs (OpenMP)!
    //     100% integer-exact deterministic predictors across C++ & JS (zero ULP drift!):
    //       - Active-Frontier Edgebreaker (0=C, 1=L, 2=R, 3=E, 4=S, 5=B; implicit first tri & restarts)
    //       - Inter-Cluster Seam-Edge Zippering (`sZip`): copies exact (gx,gy,gz) along shared cluster seams (~0.6b/vert!)
    //       - Seam Attribute Copy (`sSeamAttr` / `sSeamNor`): 0-bit exact copy of cav/UV/normals on shared page seams!
    //       - Page-Wide 360-deg Geometric Normal Accumulation across all clusters in a page (full 1-ring geoN on seams!)
    //       - Multi-Parallelogram + in-place Wiener-3/4 integer plane-lifting + Par/Other stream split
    //       - Area-weighted smooth geometric normal + interior/perimeter split + 0.5x perimeter residual prediction
    //       - Multi-neighbor midpoint 6-bit cavity OR exact integer 3D-guided affine UV prediction
    //       - K=192 Exp+RawBits moving |v|<=95 into direct 11-bit rANS symbols
    const double sx = static_cast<double>(quantGrid.extent.x) / static_cast<double>(quantGrid.posMax);
    const double sy = static_cast<double>(quantGrid.extent.y) / static_cast<double>(quantGrid.posMax);
    const double sz = static_cast<double>(quantGrid.extent.z) / static_cast<double>(quantGrid.posMax);

    struct RawBitWriter {
        std::vector<uint8_t> bytes;
        uint32_t bitAcc = 0;
        uint32_t bitCnt = 0;

        inline void pushBits(uint32_t val, uint32_t n) {
            if (n == 0u) return;
            bitAcc |= (val & ((1u << n) - 1u)) << bitCnt;
            bitCnt += n;
            while (bitCnt >= 8u) {
                bytes.push_back(static_cast<uint8_t>(bitAcc & 0xFFu));
                bitAcc >>= 8u;
                bitCnt -= 8u;
            }
        }
        inline void flush() {
            if (bitCnt > 0u) {
                bytes.push_back(static_cast<uint8_t>(bitAcc & 0xFFu));
                bitAcc = 0;
                bitCnt = 0;
            }
        }
    };

    // VMZ8 K=192 shifted 4-bucket Exp+RawBits: symbols 0..191 encode |v|<=95 directly (0 raw bits!)
    auto pushExpSym192 = [](std::vector<uint8_t>& symOut, RawBitWriter& rb, int32_t v) {
        uint32_t u = (static_cast<uint32_t>(v) << 1) ^ static_cast<uint32_t>(v >> 31);
        if (u < 192u) {
            symOut.push_back(static_cast<uint8_t>(u));
        } else {
            uint32_t shifted = u - 176u; // u - 192 + 16 >= 16
            uint32_t bl = 31u - static_cast<uint32_t>(__builtin_clz(shifted)); // 4..16
            uint32_t extra = bl - 2u; // 2..14
            uint32_t top2 = (shifted >> extra) & 3u;
            symOut.push_back(static_cast<uint8_t>(192u + (bl - 4u) * 4u + top2));
            rb.pushBits(shifted, extra);
        }
    };

    auto roundDivExact = [](int64_t num, int64_t den) -> int32_t {
        int64_t half = den >> 1;
        return static_cast<int32_t>((num >= 0 ? (num + half) : (num - half)) / den);
    };

    struct PageClusterPass1 {
        uint32_t nv = 0;
        uint8_t nx[256];
        uint8_t ny[256];
        uint8_t isBnd[256];
        int32_t seamId[256];
        uint8_t adjCnt[256];
        uint8_t adjV[256 * 8];
        double gnx[256];
        double gny[256];
        double gnz[256];
    };

    #pragma omp parallel for schedule(dynamic, 8)
    for (size_t pid = 0; pid < pages.size(); ++pid) {
        auto& page = pages[pid];
        const uint32_t clCount = static_cast<uint32_t>(page.clusterRefs.size());

        std::vector<uint8_t> clHdrBytes;
        clHdrBytes.reserve(clCount * 2);

        std::vector<uint8_t> sEb, sEbExtra, sZip, sSeamAttr, sSeamNor;
        std::vector<uint8_t> sDxP, sDyP, sDzP, sDxO, sDyO, sDzO;
        std::vector<uint8_t> sNxInt, sNyInt, sNxBnd, sNyBnd, sCav, sUvU, sUvV;
        RawBitWriter sRawBits;
        sEb.reserve(clCount * 160);
        sEbExtra.reserve(clCount * 12);
        sZip.reserve(clCount * 32);
        sSeamAttr.reserve(clCount * 32);
        sSeamNor.reserve(clCount * 32);
        sDxP.reserve(clCount * 80); sDyP.reserve(clCount * 80); sDzP.reserve(clCount * 80);
        sDxO.reserve(clCount * 24); sDyO.reserve(clCount * 24); sDzO.reserve(clCount * 24);
        sNxInt.reserve(clCount * 80); sNyInt.reserve(clCount * 80);
        sNxBnd.reserve(clCount * 32); sNyBnd.reserve(clCount * 32);
        if (!hasUvs) sCav.reserve(clCount * 80);
        else { sUvU.reserve(clCount * 80); sUvV.reserve(clCount * 80); }
        sRawBits.bytes.reserve(clCount * 112);

        // Per-page deterministic seam hash table (exact match to TS decoder!)
        std::array<int32_t, 8192> htHead;
        htHead.fill(-1);
        std::vector<int32_t> svNext, svKeyLo, svKeyHi, svGx, svGy, svGz;
        std::vector<uint8_t> svCav, svHasAttr, svNx, svNy, svHasNor, svRevNextCnt, svRevPrevCnt;
        std::vector<uint16_t> svU, svV, svGeoCnt;
        std::vector<double> svGeoX, svGeoY, svGeoZ;
        std::vector<int32_t> svRevNext, svRevPrev; // 4 slots per sid
        const size_t estSv = static_cast<size_t>(clCount) * 48 + 64;
        svNext.reserve(estSv); svKeyLo.reserve(estSv); svKeyHi.reserve(estSv);
        svGx.reserve(estSv); svGy.reserve(estSv); svGz.reserve(estSv);
        svCav.reserve(estSv); svHasAttr.reserve(estSv); svNx.reserve(estSv); svNy.reserve(estSv);
        svHasNor.reserve(estSv); svRevNextCnt.reserve(estSv); svRevPrevCnt.reserve(estSv);
        svU.reserve(estSv); svV.reserve(estSv); svGeoCnt.reserve(estSv);
        svGeoX.reserve(estSv); svGeoY.reserve(estSv); svGeoZ.reserve(estSv);
        svRevNext.reserve(estSv * 4); svRevPrev.reserve(estSv * 4);

        auto findOrInsertSeamVert = [&](uint32_t x, uint32_t y, uint32_t z) -> int32_t {
            uint32_t h = ((x * 73856093u) ^ (y * 19349663u) ^ (z * 83492791u)) & 8191u;
            int32_t kLo = static_cast<int32_t>((x & 0x7FFFu) | ((y & 0x7FFFu) << 15));
            int32_t kHi = static_cast<int32_t>(z & 0x7FFFu);
            for (int32_t id = htHead[h]; id >= 0; id = svNext[id]) {
                if (svKeyLo[id] == kLo && svKeyHi[id] == kHi) return id;
            }
            int32_t id = static_cast<int32_t>(svNext.size());
            svNext.push_back(htHead[h]);
            htHead[h] = id;
            svKeyLo.push_back(kLo);
            svKeyHi.push_back(kHi);
            svGx.push_back(static_cast<int32_t>(x));
            svGy.push_back(static_cast<int32_t>(y));
            svGz.push_back(static_cast<int32_t>(z));
            svCav.push_back(0);
            svHasAttr.push_back(0);
            svNx.push_back(0);
            svNy.push_back(0);
            svHasNor.push_back(0);
            svU.push_back(0);
            svV.push_back(0);
            svGeoCnt.push_back(0);
            svGeoX.push_back(0.0);
            svGeoY.push_back(0.0);
            svGeoZ.push_back(0.0);
            svRevNextCnt.push_back(0);
            svRevPrevCnt.push_back(0);
            svRevNext.resize(static_cast<size_t>(id + 1) * 4, -1);
            svRevPrev.resize(static_cast<size_t>(id + 1) * 4, -1);
            return id;
        };

        std::vector<PageClusterPass1> pageCl(clCount);
        int32_t prevClX0 = 0, prevClY0 = 0, prevClZ0 = 0;
        int32_t prevClU0 = 32768, prevClV0 = 32768;

        // Page Pass 1: Edgebreaker + Topology + Seam-Edge Zippering + Seam Attr Copy + GeoN Accumulation
        for (uint32_t c = 0; c < clCount; ++c) {
            const auto& ref = page.clusterRefs[c];
            const ClusterBuild& cl = levels[ref.first][ref.second];
            const ClusterBitPackInfo& pInfo = levelPackInfo[ref.first][ref.second];
            PageClusterPass1& pc1 = pageCl[c];

            const uint32_t nv = static_cast<uint32_t>(cl.globalVerts.size());
            const uint32_t nt = static_cast<uint32_t>(cl.localIndices.size() / 3);
            pc1.nv = nv;
            clHdrBytes.push_back(static_cast<uint8_t>(nv));
            clHdrBytes.push_back(static_cast<uint8_t>(nt));
            sEb.insert(sEb.end(), pInfo.ebCodes.begin(), pInfo.ebCodes.end());
            sEbExtra.insert(sEbExtra.end(), pInfo.ebExtra.begin(), pInfo.ebExtra.end());

            uint32_t gx[256], gy[256], gz[256], cav[256], u16[256], v16[256];
            for (uint32_t i = 0; i < nv; ++i) {
                uint32_t gv = cl.globalVerts[i];
                quantGrid.quantize(mesh.positions[gv], gx[i], gy[i], gz[i]);
                uint32_t qnx = 128, qny = 128;
                packOctDeterministic(mesh.normals[gv].x, mesh.normals[gv].y, mesh.normals[gv].z,
                                     127, 128, 0xFFu, qnx, qny);
                pc1.nx[i] = static_cast<uint8_t>(qnx);
                pc1.ny[i] = static_cast<uint8_t>(qny);
                cav[i] = static_cast<uint32_t>(std::clamp(static_cast<int32_t>(std::floor(mesh.cavity[gv] * 63.0f + 0.5f)), 0, 63)) & 0x3Fu;
                if (hasUvs) {
                    u16[i] = quantizeUvLinear(mesh.uvs[gv].u);
                    v16[i] = quantizeUvLinear(mesh.uvs[gv].v);
                } else {
                    u16[i] = 32768u; v16[i] = 32768u;
                }
            }

            // Build exact cluster topology pre-scan on final vertex/triangle order (100% matched in TS decoder!)
            std::vector<int16_t> heOpp(nv * nv, -1);
            for (uint32_t t = 0; t < nt; ++t) {
                uint32_t a = cl.localIndices[t * 3 + 0];
                uint32_t b = cl.localIndices[t * 3 + 1];
                uint32_t c0 = cl.localIndices[t * 3 + 2];
                if (heOpp[a * nv + b] < 0) heOpp[a * nv + b] = static_cast<int16_t>(c0);
                if (heOpp[b * nv + c0] < 0) heOpp[b * nv + c0] = static_cast<int16_t>(a);
                if (heOpp[c0 * nv + a] < 0) heOpp[c0 * nv + a] = static_cast<int16_t>(b);
            }

            std::memset(pc1.isBnd, 0, nv);
            std::memset(pc1.adjCnt, 0, nv);
            uint8_t parCnt[256] = {0};
            uint8_t parA[256 * 4], parB[256 * 4], parC[256 * 4];
            uint8_t bndFromCnt[256] = {0}, bndToCnt[256] = {0};
            uint8_t bndFrom[256 * 4], bndTo[256 * 4];
            uint8_t bndEdgeU[384], bndEdgeV[384];
            uint32_t bndEdgeCnt = 0;

            for (uint32_t t = 0; t < nt; ++t) {
                uint32_t a = cl.localIndices[t * 3 + 0];
                uint32_t b = cl.localIndices[t * 3 + 1];
                uint32_t c0 = cl.localIndices[t * 3 + 2];
                const uint32_t vs[3] = {a, b, c0};
                for (int k = 0; k < 3; ++k) {
                    uint32_t u = vs[k];
                    uint32_t v = vs[(k + 1) % 3];
                    uint32_t w = vs[(k + 2) % 3];
                    int16_t opp = heOpp[v * nv + u];
                    if (opp < 0) {
                        pc1.isBnd[u] = 1u;
                        pc1.isBnd[v] = 1u;
                        bndEdgeU[bndEdgeCnt] = static_cast<uint8_t>(u);
                        bndEdgeV[bndEdgeCnt] = static_cast<uint8_t>(v);
                        bndEdgeCnt++;
                        if (u < v && bndFromCnt[v] < 4u) bndFrom[v * 4u + bndFromCnt[v]++] = static_cast<uint8_t>(u);
                        if (v < u && bndToCnt[u] < 4u) bndTo[u * 4u + bndToCnt[u]++] = static_cast<uint8_t>(v);
                    }
                    if (u < w && v < w) {
                        if (opp >= 0 && static_cast<uint32_t>(opp) < w && parCnt[w] < 4u) {
                            uint32_t slot = w * 4u + parCnt[w]++;
                            parA[slot] = static_cast<uint8_t>(u);
                            parB[slot] = static_cast<uint8_t>(v);
                            parC[slot] = static_cast<uint8_t>(opp);
                        }
                    }
                    if (u < v) {
                        if (pc1.adjCnt[v] < 8u) pc1.adjV[v * 8u + pc1.adjCnt[v]++] = static_cast<uint8_t>(u);
                    } else if (v < u) {
                        if (pc1.adjCnt[u] < 8u) pc1.adjV[u * 8u + pc1.adjCnt[u]++] = static_cast<uint8_t>(v);
                    }
                }
            }

            // Vertex Pass 1: Seam-Edge Zippering + Multi-Parallelogram/Wiener + Seam Attr Copy
            for (uint32_t i = 0; i < nv; ++i) {
                const uint32_t nPar = parCnt[i];
                const int32_t refA = nPar > 0u ? static_cast<int32_t>(parA[i * 4u]) : -1;
                const int32_t refB = nPar > 0u ? static_cast<int32_t>(parB[i * 4u]) : -1;
                const int32_t refC = nPar > 0u ? static_cast<int32_t>(parC[i * 4u]) : -1;

                bool zipped = false;
                int32_t hitSid = -1;
                if (pc1.isBnd[i] && (bndFromCnt[i] > 0u || bndToCnt[i] > 0u)) {
                    int32_t cand[3];
                    int candCnt = 0;
                    for (uint32_t k = 0; k < bndFromCnt[i] && candCnt < 3; ++k) {
                        int32_t uSid = pc1.seamId[bndFrom[i * 4u + k]];
                        if (uSid < 0) continue;
                        uint8_t rCnt = svRevNextCnt[uSid];
                        for (uint8_t r = 0; r < rCnt && candCnt < 3; ++r) {
                            int32_t tSid = svRevNext[static_cast<size_t>(uSid) * 4 + r];
                            bool dup = false;
                            for (int m = 0; m < candCnt; ++m) if (cand[m] == tSid) { dup = true; break; }
                            if (!dup) cand[candCnt++] = tSid;
                        }
                    }
                    for (uint32_t k = 0; k < bndToCnt[i] && candCnt < 3; ++k) {
                        int32_t uSid = pc1.seamId[bndTo[i * 4u + k]];
                        if (uSid < 0) continue;
                        uint8_t rCnt = svRevPrevCnt[uSid];
                        for (uint8_t r = 0; r < rCnt && candCnt < 3; ++r) {
                            int32_t tSid = svRevPrev[static_cast<size_t>(uSid) * 4 + r];
                            bool dup = false;
                            for (int m = 0; m < candCnt; ++m) if (cand[m] == tSid) { dup = true; break; }
                            if (!dup) cand[candCnt++] = tSid;
                        }
                    }
                    if (candCnt > 0) {
                        int matchIdx = -1;
                        for (int m = 0; m < candCnt; ++m) {
                            int32_t cs = cand[m];
                            if (svGx[cs] == static_cast<int32_t>(gx[i]) &&
                                svGy[cs] == static_cast<int32_t>(gy[i]) &&
                                svGz[cs] == static_cast<int32_t>(gz[i])) {
                                matchIdx = m;
                                break;
                            }
                        }
                        sZip.push_back(static_cast<uint8_t>(matchIdx + 1));
                        if (matchIdx >= 0) {
                            zipped = true;
                            hitSid = cand[matchIdx];
                        }
                    }
                }

                if (!zipped) {
                    int32_t px = prevClX0, py = prevClY0, pz = prevClZ0;
                    if (nPar > 0u) {
                        int64_t sumX = 0, sumY = 0, sumZ = 0;
                        const uint32_t base = i * 4u;
                        for (uint32_t k = 0; k < nPar; ++k) {
                            uint32_t a = parA[base + k], b = parB[base + k], c0 = parC[base + k];
                            sumX += static_cast<int32_t>(gx[a]) + static_cast<int32_t>(gx[b]) - static_cast<int32_t>(gx[c0]);
                            sumY += static_cast<int32_t>(gy[a]) + static_cast<int32_t>(gy[b]) - static_cast<int32_t>(gy[c0]);
                            sumZ += static_cast<int32_t>(gz[a]) + static_cast<int32_t>(gz[b]) - static_cast<int32_t>(gz[c0]);
                        }
                        px = roundDivExact(sumX, nPar);
                        py = roundDivExact(sumY, nPar);
                        pz = roundDivExact(sumZ, nPar);
                        int32_t dx = static_cast<int32_t>(gx[i]) - px;
                        int32_t dy = static_cast<int32_t>(gy[i]) - py;
                        int32_t dz = static_cast<int32_t>(gz[i]) - pz;
                        int32_t ldx = dx, ldy = dy, ldz = dz;
                        int64_t e1x = static_cast<int32_t>(gx[refA]) - static_cast<int32_t>(gx[refC]);
                        int64_t e1y = static_cast<int32_t>(gy[refA]) - static_cast<int32_t>(gy[refC]);
                        int64_t e1z = static_cast<int32_t>(gz[refA]) - static_cast<int32_t>(gz[refC]);
                        int64_t e2x = static_cast<int32_t>(gx[refB]) - static_cast<int32_t>(gx[refC]);
                        int64_t e2y = static_cast<int32_t>(gy[refB]) - static_cast<int32_t>(gy[refC]);
                        int64_t e2z = static_cast<int32_t>(gz[refB]) - static_cast<int32_t>(gz[refC]);
                        int64_t nxT = e1y * e2z - e1z * e2y;
                        int64_t nyT = e1z * e2x - e1x * e2z;
                        int64_t nzT = e1x * e2y - e1y * e2x;
                        int64_t ax = std::abs(nxT), ay = std::abs(nyT), az = std::abs(nzT);
                        if (az >= ax && az >= ay && az > 0) {
                            ldz = dz - static_cast<int32_t>((-3LL * (nxT * dx + nyT * dy)) / (4LL * nzT));
                        } else if (ay >= ax && ay > 0) {
                            ldy = dy - static_cast<int32_t>((-3LL * (nxT * dx + nzT * dz)) / (4LL * nyT));
                        } else if (ax > 0) {
                            ldx = dx - static_cast<int32_t>((-3LL * (nyT * dy + nzT * dz)) / (4LL * nxT));
                        }
                        pushExpSym192(sDxP, sRawBits, ldx);
                        pushExpSym192(sDyP, sRawBits, ldy);
                        pushExpSym192(sDzP, sRawBits, ldz);
                    } else {
                        if (pc1.adjCnt[i] > 0u) {
                            int64_t sumX = 0, sumY = 0, sumZ = 0;
                            const uint32_t kCnt = pc1.adjCnt[i];
                            const uint32_t base = i * 8u;
                            for (uint32_t k = 0; k < kCnt; ++k) {
                                uint32_t u = pc1.adjV[base + k];
                                sumX += gx[u]; sumY += gy[u]; sumZ += gz[u];
                            }
                            px = roundDivExact(sumX, kCnt);
                            py = roundDivExact(sumY, kCnt);
                            pz = roundDivExact(sumZ, kCnt);
                        } else if (i > 0u) {
                            px = static_cast<int32_t>(gx[i - 1]);
                            py = static_cast<int32_t>(gy[i - 1]);
                            pz = static_cast<int32_t>(gz[i - 1]);
                        }
                        pushExpSym192(sDxO, sRawBits, static_cast<int32_t>(gx[i]) - px);
                        pushExpSym192(sDyO, sRawBits, static_cast<int32_t>(gy[i]) - py);
                        pushExpSym192(sDzO, sRawBits, static_cast<int32_t>(gz[i]) - pz);
                    }
                }

                int32_t sid = -1;
                if (pc1.isBnd[i]) {
                    sid = zipped ? hitSid : findOrInsertSeamVert(gx[i], gy[i], gz[i]);
                }
                pc1.seamId[i] = sid;

                // Attribute (cavity or UV): check page seam cache first!
                if (!hasUvs) {
                    if (sid >= 0 && svHasAttr[sid]) {
                        if (cav[i] == svCav[sid]) {
                            sSeamAttr.push_back(0u);
                        } else {
                            sSeamAttr.push_back(1u);
                            int32_t dc = (static_cast<int32_t>(cav[i]) - static_cast<int32_t>(svCav[sid])) & 0x3F;
                            if (dc >= 32) dc -= 64;
                            sCav.push_back(static_cast<uint8_t>(((static_cast<uint32_t>(dc) << 1) ^ static_cast<uint32_t>(dc >> 31)) & 0x3Fu));
                        }
                    } else {
                        int32_t pcav = 32;
                        if (nPar > 0u) {
                            int64_t sumCav = 0;
                            const uint32_t base = i * 4u;
                            for (uint32_t k = 0; k < nPar; ++k) sumCav += static_cast<int32_t>(cav[parA[base + k]]) + static_cast<int32_t>(cav[parB[base + k]]);
                            pcav = static_cast<int32_t>((sumCav + static_cast<int64_t>(nPar)) / (2LL * static_cast<int64_t>(nPar)));
                        } else if (pc1.adjCnt[i] > 0u) {
                            int64_t sumCav = 0;
                            const uint32_t kCnt = pc1.adjCnt[i];
                            const uint32_t base = i * 8u;
                            for (uint32_t k = 0; k < kCnt; ++k) sumCav += cav[pc1.adjV[base + k]];
                            pcav = roundDivExact(sumCav, kCnt);
                        } else if (i > 0u) {
                            pcav = static_cast<int32_t>(cav[i - 1]);
                        }
                        int32_t dc = (static_cast<int32_t>(cav[i]) - pcav) & 0x3F;
                        if (dc >= 32) dc -= 64;
                        sCav.push_back(static_cast<uint8_t>(((static_cast<uint32_t>(dc) << 1) ^ static_cast<uint32_t>(dc >> 31)) & 0x3Fu));
                        if (sid >= 0) { svCav[sid] = static_cast<uint8_t>(cav[i]); svHasAttr[sid] = 1u; }
                    }
                } else {
                    bool needUvEnc = true;
                    if (sid >= 0 && svHasAttr[sid]) {
                        if (u16[i] == svU[sid] && v16[i] == svV[sid]) {
                            sSeamAttr.push_back(0u);
                            needUvEnc = false;
                        } else {
                            sSeamAttr.push_back(1u);
                        }
                    }
                    if (needUvEnc) {
                        int32_t pu = prevClU0, pv = prevClV0;
                        if (nPar > 0u) {
                            int64_t sumU = 0, sumV = 0;
                            const uint32_t base = i * 4u;
                            for (uint32_t k = 0; k < nPar; ++k) {
                                uint32_t a = parA[base + k], b = parB[base + k], c0 = parC[base + k];
                                sumU += static_cast<int32_t>(u16[a]) + static_cast<int32_t>(u16[b]) - static_cast<int32_t>(u16[c0]);
                                sumV += static_cast<int32_t>(v16[a]) + static_cast<int32_t>(v16[b]) - static_cast<int32_t>(v16[c0]);
                            }
                            pu = roundDivExact(sumU, nPar);
                            pv = roundDivExact(sumV, nPar);
                            int32_t e1x = static_cast<int32_t>(gx[refA]) - static_cast<int32_t>(gx[refC]);
                            int32_t e1y = static_cast<int32_t>(gy[refA]) - static_cast<int32_t>(gy[refC]);
                            int32_t e1z = static_cast<int32_t>(gz[refA]) - static_cast<int32_t>(gz[refC]);
                            int32_t e2x = static_cast<int32_t>(gx[refB]) - static_cast<int32_t>(gx[refC]);
                            int32_t e2y = static_cast<int32_t>(gy[refB]) - static_cast<int32_t>(gy[refC]);
                            int32_t e2z = static_cast<int32_t>(gz[refB]) - static_cast<int32_t>(gz[refC]);
                            int32_t dpx = static_cast<int32_t>(gx[i]) - static_cast<int32_t>(gx[refC]);
                            int32_t dpy = static_cast<int32_t>(gy[i]) - static_cast<int32_t>(gy[refC]);
                            int32_t dpz = static_cast<int32_t>(gz[i]) - static_cast<int32_t>(gz[refC]);
                            int32_t maxC = std::max({std::abs(e1x), std::abs(e1y), std::abs(e1z),
                                                     std::abs(e2x), std::abs(e2y), std::abs(e2z),
                                                     std::abs(dpx), std::abs(dpy), std::abs(dpz)});
                            int sh = 0;
                            while (maxC > 255) { maxC >>= 1; sh++; }
                            int64_t a1x = e1x >> sh, a1y = e1y >> sh, a1z = e1z >> sh;
                            int64_t a2x = e2x >> sh, a2y = e2y >> sh, a2z = e2z >> sh;
                            int64_t bpx = dpx >> sh, bpy = dpy >> sh, bpz = dpz >> sh;
                            int64_t d11 = a1x * a1x + a1y * a1y + a1z * a1z;
                            int64_t d12 = a1x * a2x + a1y * a2y + a1z * a2z;
                            int64_t d22 = a2x * a2x + a2y * a2y + a2z * a2z;
                            int64_t det = d11 * d22 - d12 * d12;
                            if (det > 0) {
                                int64_t r1 = bpx * a1x + bpy * a1y + bpz * a1z;
                                int64_t r2 = bpx * a2x + bpy * a2y + bpz * a2z;
                                int64_t alQ = ((r1 * d22 - r2 * d12) * 256LL) / det;
                                int64_t beQ = ((d11 * r2 - d12 * r1) * 256LL) / det;
                                if (alQ > -1024 && alQ < 1024 && beQ > -1024 && beQ < 1024) {
                                    int32_t duA = ((static_cast<int32_t>(u16[refA]) - static_cast<int32_t>(u16[refC]) + 32768) & 0xFFFF) - 32768;
                                    int32_t duB = ((static_cast<int32_t>(u16[refB]) - static_cast<int32_t>(u16[refC]) + 32768) & 0xFFFF) - 32768;
                                    int32_t dvA = ((static_cast<int32_t>(v16[refA]) - static_cast<int32_t>(v16[refC]) + 32768) & 0xFFFF) - 32768;
                                    int32_t dvB = ((static_cast<int32_t>(v16[refB]) - static_cast<int32_t>(v16[refC]) + 32768) & 0xFFFF) - 32768;
                                    pu = (static_cast<int32_t>(u16[refC]) + static_cast<int32_t>((alQ * duA + beQ * duB) / 256LL)) & 0xFFFF;
                                    pv = (static_cast<int32_t>(v16[refC]) + static_cast<int32_t>((alQ * dvA + beQ * dvB) / 256LL)) & 0xFFFF;
                                }
                            }
                        } else if (pc1.adjCnt[i] > 0u) {
                            int64_t sumU = 0, sumV = 0;
                            const uint32_t kCnt = pc1.adjCnt[i];
                            const uint32_t base = i * 8u;
                            for (uint32_t k = 0; k < kCnt; ++k) { sumU += u16[pc1.adjV[base + k]]; sumV += v16[pc1.adjV[base + k]]; }
                            pu = roundDivExact(sumU, kCnt);
                            pv = roundDivExact(sumV, kCnt);
                        } else if (i > 0u) {
                            pu = static_cast<int32_t>(u16[i - 1]);
                            pv = static_cast<int32_t>(v16[i - 1]);
                        }
                        int32_t du = (static_cast<int32_t>(u16[i]) - pu) & 0xFFFF;
                        if (du >= 32768) du -= 65536;
                        int32_t dv = (static_cast<int32_t>(v16[i]) - pv) & 0xFFFF;
                        if (dv >= 32768) dv -= 65536;
                        pushExpSym192(sUvU, sRawBits, du);
                        pushExpSym192(sUvV, sRawBits, dv);
                        if (sid >= 0 && !svHasAttr[sid]) {
                            svU[sid] = static_cast<uint16_t>(u16[i]);
                            svV[sid] = static_cast<uint16_t>(v16[i]);
                            svHasAttr[sid] = 1u;
                        }
                    }
                }
            }
            if (nv > 0) {
                prevClX0 = static_cast<int32_t>(gx[0]);
                prevClY0 = static_cast<int32_t>(gy[0]);
                prevClZ0 = static_cast<int32_t>(gz[0]);
                if (hasUvs) {
                    prevClU0 = static_cast<int32_t>(u16[0]);
                    prevClV0 = static_cast<int32_t>(v16[0]);
                }
            }

            // Compute cluster area-weighted smooth geometric normals & accumulate across page seams!
            std::memset(pc1.gnx, 0, nv * sizeof(double));
            std::memset(pc1.gny, 0, nv * sizeof(double));
            std::memset(pc1.gnz, 0, nv * sizeof(double));
            for (uint32_t ti = 0; ti < nt; ++ti) {
                uint32_t n0 = cl.localIndices[ti * 3 + 0];
                uint32_t n1 = cl.localIndices[ti * 3 + 1];
                uint32_t n2 = cl.localIndices[ti * 3 + 2];
                double e1x = (static_cast<double>(gx[n1]) - static_cast<double>(gx[n0])) * sx;
                double e1y = (static_cast<double>(gy[n1]) - static_cast<double>(gy[n0])) * sy;
                double e1z = (static_cast<double>(gz[n1]) - static_cast<double>(gz[n0])) * sz;
                double e2x = (static_cast<double>(gx[n2]) - static_cast<double>(gx[n0])) * sx;
                double e2y = (static_cast<double>(gy[n2]) - static_cast<double>(gy[n0])) * sy;
                double e2z = (static_cast<double>(gz[n2]) - static_cast<double>(gz[n0])) * sz;
                double cx = e1y * e2z - e1z * e2y;
                double cy = e1z * e2x - e1x * e2z;
                double cz = e1x * e2y - e1y * e2x;
                pc1.gnx[n0] += cx; pc1.gny[n0] += cy; pc1.gnz[n0] += cz;
                pc1.gnx[n1] += cx; pc1.gny[n1] += cy; pc1.gnz[n1] += cz;
                pc1.gnx[n2] += cx; pc1.gny[n2] += cy; pc1.gnz[n2] += cz;
            }
            for (uint32_t i = 0; i < nv; ++i) {
                int32_t sid = pc1.seamId[i];
                if (sid >= 0) {
                    svGeoX[sid] += pc1.gnx[i];
                    svGeoY[sid] += pc1.gny[i];
                    svGeoZ[sid] += pc1.gnz[i];
                    svGeoCnt[sid]++;
                }
            }
            // Insert this cluster's directed boundary edges (a -> b) into page reverse-edge zipper tables!
            for (uint32_t e = 0; e < bndEdgeCnt; ++e) {
                int32_t sidA = pc1.seamId[bndEdgeU[e]];
                int32_t sidB = pc1.seamId[bndEdgeV[e]];
                if (sidA < 0 || sidB < 0) continue;
                uint8_t nCnt = svRevNextCnt[sidB];
                if (nCnt < 4u) {
                    bool dup = false;
                    for (uint8_t k = 0; k < nCnt; ++k) if (svRevNext[static_cast<size_t>(sidB) * 4 + k] == sidA) { dup = true; break; }
                    if (!dup) { svRevNext[static_cast<size_t>(sidB) * 4 + nCnt] = sidA; svRevNextCnt[sidB] = nCnt + 1u; }
                }
                uint8_t pCnt = svRevPrevCnt[sidA];
                if (pCnt < 4u) {
                    bool dup = false;
                    for (uint8_t k = 0; k < pCnt; ++k) if (svRevPrev[static_cast<size_t>(sidA) * 4 + k] == sidB) { dup = true; break; }
                    if (!dup) { svRevPrev[static_cast<size_t>(sidA) * 4 + pCnt] = sidB; svRevPrevCnt[sidA] = pCnt + 1u; }
                }
            }
        }

        // Page Pass 2: Page-Wide 360-deg GeoN + Seam Normal Copy + 0.5x Outer-Perimeter Residual Prediction
        for (uint32_t c = 0; c < clCount; ++c) {
            const PageClusterPass1& pc1 = pageCl[c];
            const uint32_t nv = pc1.nv;
            int32_t dnxArr[256], dnyArr[256];
            for (uint32_t i = 0; i < nv; ++i) {
                if (!pc1.isBnd[i]) {
                    uint32_t pgnx = 128, pgny = 128;
                    packOctDeterministic(pc1.gnx[i], pc1.gny[i], pc1.gnz[i], 127, 128, 0xFFu, pgnx, pgny);
                    int32_t dnx = (static_cast<int32_t>(pc1.nx[i]) - static_cast<int32_t>(pgnx)) & 0xFF;
                    if (dnx >= 128) dnx -= 256;
                    int32_t dny = (static_cast<int32_t>(pc1.ny[i]) - static_cast<int32_t>(pgny)) & 0xFF;
                    if (dny >= 128) dny -= 256;
                    dnxArr[i] = dnx;
                    dnyArr[i] = dny;
                    sNxInt.push_back(static_cast<uint8_t>(((static_cast<uint32_t>(dnx) << 1) ^ static_cast<uint32_t>(dnx >> 31)) & 0xFFu));
                    sNyInt.push_back(static_cast<uint8_t>(((static_cast<uint32_t>(dny) << 1) ^ static_cast<uint32_t>(dny >> 31)) & 0xFFu));
                } else {
                    int32_t sid = pc1.seamId[i];
                    if (svHasNor[sid]) {
                        if (pc1.nx[i] == svNx[sid] && pc1.ny[i] == svNy[sid]) {
                            sSeamNor.push_back(0u);
                        } else {
                            sSeamNor.push_back(1u);
                            int32_t rx = (static_cast<int32_t>(pc1.nx[i]) - static_cast<int32_t>(svNx[sid])) & 0xFF;
                            if (rx >= 128) rx -= 256;
                            int32_t ry = (static_cast<int32_t>(pc1.ny[i]) - static_cast<int32_t>(svNy[sid])) & 0xFF;
                            if (ry >= 128) ry -= 256;
                            sNxBnd.push_back(static_cast<uint8_t>(((static_cast<uint32_t>(rx) << 1) ^ static_cast<uint32_t>(rx >> 31)) & 0xFFu));
                            sNyBnd.push_back(static_cast<uint8_t>(((static_cast<uint32_t>(ry) << 1) ^ static_cast<uint32_t>(ry >> 31)) & 0xFFu));
                        }
                        dnxArr[i] = 0;
                        dnyArr[i] = 0;
                    } else {
                        uint32_t pgnx = 128, pgny = 128;
                        packOctDeterministic(svGeoX[sid], svGeoY[sid], svGeoZ[sid], 127, 128, 0xFFu, pgnx, pgny);
                        int32_t dnx = (static_cast<int32_t>(pc1.nx[i]) - static_cast<int32_t>(pgnx)) & 0xFF;
                        if (dnx >= 128) dnx -= 256;
                        int32_t dny = (static_cast<int32_t>(pc1.ny[i]) - static_cast<int32_t>(pgny)) & 0xFF;
                        if (dny >= 128) dny -= 256;
                        dnxArr[i] = dnx;
                        dnyArr[i] = dny;
                        if (svGeoCnt[sid] >= 2u) {
                            sNxInt.push_back(static_cast<uint8_t>(((static_cast<uint32_t>(dnx) << 1) ^ static_cast<uint32_t>(dnx >> 31)) & 0xFFu));
                            sNyInt.push_back(static_cast<uint8_t>(((static_cast<uint32_t>(dny) << 1) ^ static_cast<uint32_t>(dny >> 31)) & 0xFFu));
                        } else {
                            int32_t sxR = 0, syR = 0, kR = 0;
                            const uint32_t kCnt = pc1.adjCnt[i];
                            const uint32_t base = i * 8u;
                            for (uint32_t k = 0; k < kCnt; ++k) {
                                uint32_t u = pc1.adjV[base + k];
                                if (pc1.isBnd[u]) { sxR += dnxArr[u]; syR += dnyArr[u]; kR++; }
                            }
                            int32_t pRx = kR > 0 ? (sxR / (2 * kR)) : 0;
                            int32_t pRy = kR > 0 ? (syR / (2 * kR)) : 0;
                            int32_t rdx = (dnx - pRx) & 0xFF; if (rdx >= 128) rdx -= 256;
                            int32_t rdy = (dny - pRy) & 0xFF; if (rdy >= 128) rdy -= 256;
                            sNxBnd.push_back(static_cast<uint8_t>(((static_cast<uint32_t>(rdx) << 1) ^ static_cast<uint32_t>(rdx >> 31)) & 0xFFu));
                            sNyBnd.push_back(static_cast<uint8_t>(((static_cast<uint32_t>(rdy) << 1) ^ static_cast<uint32_t>(rdy >> 31)) & 0xFFu));
                        }
                        svNx[sid] = pc1.nx[i];
                        svNy[sid] = pc1.ny[i];
                        svHasNor[sid] = 1u;
                    }
                }
            }
        }

        sRawBits.flush();

        // Assemble self-contained VMZ8 page blob (92-byte header + clHdrBytes + 19 SoA streams):
        //   [u32 magic="VMZ8", u32 decodedByteSize, u32 clusterCount, u32 flags, u32 streamLens[19], clHdrBytes[clCount*2], 19 SoA streams]
        const std::vector<uint8_t>* streams[19] = {
            &sEb, &sEbExtra, &sZip, &sSeamAttr, &sSeamNor,
            &sDxP, &sDyP, &sDzP, &sDxO, &sDyO, &sDzO,
            &sNxInt, &sNyInt, &sNxBnd, &sNyBnd, &sCav, &sUvU, &sUvV, &sRawBits.bytes
        };
        uint32_t streamTotal = 0;
        for (int s = 0; s < 19; ++s) streamTotal += static_cast<uint32_t>(streams[s]->size());
        uint32_t blobSize = 16u + 76u + static_cast<uint32_t>(clHdrBytes.size()) + streamTotal;
        page.vmz3Blob.resize(blobSize);
        uint8_t* dst = page.vmz3Blob.data();

        uint32_t vmzFlags = (hasUvs ? 1u : 0u) | (quantGrid.posBits == 15u ? 2u : 0u) | 16u;
        uint32_t hdr4[4] = { VMZ8_MAGIC, page.decodedByteSize, clCount, vmzFlags };
        std::memcpy(dst, hdr4, 16);
        uint32_t slens[19];
        for (int s = 0; s < 19; ++s) slens[s] = static_cast<uint32_t>(streams[s]->size());
        std::memcpy(dst + 16, slens, 76);
        uint32_t off = 92;
        if (!clHdrBytes.empty()) {
            std::memcpy(dst + off, clHdrBytes.data(), clHdrBytes.size());
            off += static_cast<uint32_t>(clHdrBytes.size());
        }
        for (int s = 0; s < 19; ++s) {
            if (!streams[s]->empty()) {
                std::memcpy(dst + off, streams[s]->data(), streams[s]->size());
                off += static_cast<uint32_t>(streams[s]->size());
            }
        }
    }

    // 6. Write `.vgm` v3 file
    std::cout << "  [4/4] Writing binary `.vgm` v3 (bit-packed GPU + VMZ3 pre-encoded wire) to " << outPath << "...\n";

    FileHeader hdr{};
    hdr.magic = VGM_MAGIC;
    hdr.version = VGM_VERSION;
    hdr.flags = headerFlags;
    hdr.totalClusters = totalClusters;
    hdr.totalPages = static_cast<uint32_t>(pages.size());
    hdr.rootPageCount = 1;
    hdr.maxLodLevel = maxLod;
    hdr.sourceTriangleCount = stats.sourceTris;
    hdr.sourceVertexCount = stats.sourceVerts;
    hdr.totalDagTriangles = totalDagTris;
    hdr.maxPageBytes = maxPageBytes;
    hdr.totalGroups = totalGroups;
    hdr.aabbMin[0] = quantGrid.minB.x; hdr.aabbMin[1] = quantGrid.minB.y; hdr.aabbMin[2] = quantGrid.minB.z;
    hdr.aabbMax[0] = aabbMax.x;        hdr.aabbMax[1] = aabbMax.y;        hdr.aabbMax[2] = aabbMax.z;

    hdr.clusterMetaOffset = sizeof(FileHeader);
    hdr.pageTableOffset = hdr.clusterMetaOffset + static_cast<uint64_t>(flatClusterMeta.size()) * sizeof(ClusterMeta);
    hdr.groupDirOffset = hdr.pageTableOffset + static_cast<uint64_t>(pages.size()) * sizeof(PageDirEntry);
    hdr.groupDepsOffset = hdr.groupDirOffset + static_cast<uint64_t>(groupDir.size()) * sizeof(GroupDirEntry);
    hdr.pageDataOffset = hdr.groupDepsOffset + static_cast<uint64_t>(flatGroupDeps.size()) * sizeof(uint32_t);
    hdr.pageDataOffset = (hdr.pageDataOffset + 15ull) & ~15ull;
    hdr.totalGroupDeps = static_cast<uint32_t>(flatGroupDeps.size());
    hdr.rootGroupId = rootGroupId;

    std::vector<PageDirEntry> pageDir(pages.size());
    uint64_t cursor = hdr.pageDataOffset;
    for (uint32_t pid = 0; pid < pages.size(); ++pid) {
        uint32_t wireSize = static_cast<uint32_t>(pages[pid].vmz3Blob.size());
        pageDir[pid].byteOffset = cursor;
        pageDir[pid].byteSize = wireSize;
        pageDir[pid].decodedByteSize = pages[pid].decodedByteSize;
        pageDir[pid].clusterStart = pages[pid].clusterStart;
        pageDir[pid].clusterCount = static_cast<uint32_t>(pages[pid].clusterRefs.size());
        pageDir[pid].groupCount = static_cast<uint32_t>(pages[pid].groups.size());
        pageDir[pid].lodLevel = pages[pid].lodLevel;
        cursor += wireSize;
    }

    std::ofstream out(outPath, std::ios::binary);
    if (!out) {
        throw std::runtime_error("Failed to open output file: " + outPath);
    }

    out.write(reinterpret_cast<const char*>(&hdr), sizeof(hdr));
    out.write(reinterpret_cast<const char*>(flatClusterMeta.data()),
              static_cast<std::streamsize>(flatClusterMeta.size() * sizeof(ClusterMeta)));
    out.write(reinterpret_cast<const char*>(pageDir.data()),
              static_cast<std::streamsize>(pageDir.size() * sizeof(PageDirEntry)));
    out.write(reinterpret_cast<const char*>(groupDir.data()),
              static_cast<std::streamsize>(groupDir.size() * sizeof(GroupDirEntry)));
    if (!flatGroupDeps.empty()) {
        out.write(reinterpret_cast<const char*>(flatGroupDeps.data()),
                  static_cast<std::streamsize>(flatGroupDeps.size() * sizeof(uint32_t)));
    }
    uint64_t curPos = static_cast<uint64_t>(out.tellp());
    if (curPos < hdr.pageDataOffset) {
        std::vector<char> zeros(hdr.pageDataOffset - curPos, 0);
        out.write(zeros.data(), static_cast<std::streamsize>(zeros.size()));
    }
    for (const auto& p : pages) {
        out.write(reinterpret_cast<const char*>(p.vmz3Blob.data()),
                  static_cast<std::streamsize>(p.vmz3Blob.size()));
    }
    out.close();

    double avgGDeps = static_cast<double>(flatGroupDeps.size()) / std::max(1u, totalGroups);
    double gpuMb = static_cast<double>(totalDecodedGpuBytes) / (1024.0 * 1024.0);
    std::cout << "  Per-group DAG:   " << totalGroups << " groups, avg "
              << std::fixed << std::setprecision(2) << avgGDeps << " parent groups/group | "
              << "Bit-packed GPU pool total: " << gpuMb << " MB across " << pages.size() << " pages\n";

    stats.totalDagClusters = totalClusters;
    stats.totalDagTris = totalDagTris;
    stats.totalPages = static_cast<uint32_t>(pages.size());
    stats.rootPageCount = 1;
    stats.maxLodLevel = maxLod;
    stats.fileBytes = cursor;
    return stats;
}

} // namespace vgm
