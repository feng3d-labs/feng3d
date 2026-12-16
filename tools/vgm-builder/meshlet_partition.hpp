// 修改自 webgpu-virtual-mesh（Apache-2.0，https://github.com/ericflo/webgpu-virtual-mesh，commit 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167）；
// 由 feng3d 贡献者于 2026-12-16 vendor 到 feng3d 离线资产管线（仅添加本来源/修改声明，算法与实现未改动）；详见 THIRD_PARTY_NOTICES.md。
#pragma once

#include "vgm_format.hpp"
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <vector>

namespace vgm {

constexpr uint32_t INVALID_IDX = 0xFFFFFFFFu;

struct ClusterBuild {
    std::vector<uint32_t> globalVerts; // unique global vertex IDs (<= 256)
    std::vector<uint8_t> localIndices; // 3 * triCount local indices into globalVerts
    uint32_t lodLevel = 0;
    uint32_t groupId = 0;              // parent group this cluster belongs to
    uint32_t childGroupId = INVALID_IDX; // group that generated this cluster (INVALID for LOD 0)
    float ownError = -1.0f;
    float parentError = 1e30f;
    Sphere cullSphere;
    Sphere ownSphere;
    Sphere parentSphere;
    Vec3 coneAxis = {0.0f, 1.0f, 0.0f};
    float coneCutoff = 1.0f;
    bool coneValid = false;
    uint32_t pageId = INVALID_PAGE;
    uint32_t childPageId = INVALID_PAGE;
    uint32_t clusterDataOff = 0;
};

// Tight iterative bounding sphere (Ritter + Bouncing Bubble refinement)
inline Sphere computeBoundingSphere(const std::vector<Vec3>& pts) {
    if (pts.empty()) return {{0, 0, 0}, 0.0f};
    if (pts.size() == 1) return {pts[0], 0.0f};

    // Pass 1: Ritter extremal points along X, Y, Z
    size_t minX = 0, maxX = 0, minY = 0, maxY = 0, minZ = 0, maxZ = 0;
    for (size_t i = 1; i < pts.size(); ++i) {
        if (pts[i].x < pts[minX].x) minX = i;
        if (pts[i].x > pts[maxX].x) maxX = i;
        if (pts[i].y < pts[minY].y) minY = i;
        if (pts[i].y > pts[maxY].y) maxY = i;
        if (pts[i].z < pts[minZ].z) minZ = i;
        if (pts[i].z > pts[maxZ].z) maxZ = i;
    }
    float dx = lengthSq(pts[maxX] - pts[minX]);
    float dy = lengthSq(pts[maxY] - pts[minY]);
    float dz = lengthSq(pts[maxZ] - pts[minZ]);
    size_t a = minX, b = maxX;
    if (dy >= dx && dy >= dz) { a = minY; b = maxY; }
    else if (dz >= dx && dz >= dy) { a = minZ; b = maxZ; }

    Vec3 c = (pts[a] + pts[b]) * 0.5f;
    float r = length(pts[b] - c);

    // 2 passes of Ritter growth + Bouncing Bubble contraction for very tight fit
    for (int pass = 0; pass < 2; ++pass) {
        for (const Vec3& p : pts) {
            Vec3 d = p - c;
            float distSq = lengthSq(d);
            if (distSq > r * r) {
                float dist = std::sqrt(distSq);
                float newR = (r + dist) * 0.5f;
                c += d * ((newR - r) / dist);
                r = newR;
            }
        }
        // Slightly shrink toward centroid on first pass then re-enclose
        if (pass == 0) {
            r *= 0.96f;
        }
    }

    // Final exact radius guarantee (strict enclosure of all points)
    float maxDistSq = 0.0f;
    for (const Vec3& p : pts) {
        maxDistSq = std::max(maxDistSq, lengthSq(p - c));
    }
    r = std::sqrt(maxDistSq) + 1e-6f;
    return {c, r};
}

// Monotonically enclosing sphere containing a set of spheres (plus optional points)
inline Sphere mergeSpheres(const std::vector<Sphere>& spheres) {
    if (spheres.empty()) return {{0, 0, 0}, 0.0f};
    if (spheres.size() == 1) return spheres[0];

    // Weighted center average
    Vec3 c{0, 0, 0};
    for (const auto& s : spheres) c += s.center;
    c = c / static_cast<float>(spheres.size());

    // Find extremal sphere pair for tighter initial center
    float r = 0.0f;
    for (const auto& s : spheres) {
        r = std::max(r, length(s.center - c) + s.radius);
    }

    // Iterative tightening (Welzl/Ritter style for spheres)
    for (int iter = 0; iter < 6; ++iter) {
        size_t farIdx = 0;
        float farDist = -1.0f;
        for (size_t i = 0; i < spheres.size(); ++i) {
            float d = length(spheres[i].center - c) + spheres[i].radius;
            if (d > farDist) {
                farDist = d;
                farIdx = i;
            }
        }
        Vec3 dir = spheres[farIdx].center - c;
        float len = length(dir);
        if (len > 1e-7f) {
            // Nudge center slightly toward farthest sphere to tighten radius
            float step = 0.15f / static_cast<float>(iter + 1);
            Vec3 candC = c + dir * step;
            float candR = 0.0f;
            for (const auto& s : spheres) {
                candR = std::max(candR, length(s.center - candC) + s.radius);
            }
            if (candR < r) {
                c = candC;
                r = candR;
            }
        }
    }

    // Final strict enclosure verification with tiny safety epsilon
    float exactR = 0.0f;
    for (const auto& s : spheres) {
        exactR = std::max(exactR, length(s.center - c) + s.radius);
    }
    return {c, exactR + 1e-5f};
}

// Compute tight cull sphere and conservative backface normal cone for a cluster
inline void finalizeClusterBounds(ClusterBuild& cl, const std::vector<Vec3>& globalPositions) {
    std::vector<Vec3> pts;
    pts.reserve(cl.globalVerts.size());
    for (uint32_t gv : cl.globalVerts) {
        pts.push_back(globalPositions[gv]);
    }
    cl.cullSphere = computeBoundingSphere(pts);

    // Compute normal cone from triangle face normals
    const size_t nt = cl.localIndices.size() / 3;
    Vec3 avgN{0, 0, 0};
    std::vector<Vec3> faceNormals;
    faceNormals.reserve(nt);

    for (size_t t = 0; t < nt; ++t) {
        const Vec3& p0 = globalPositions[cl.globalVerts[cl.localIndices[t * 3 + 0]]];
        const Vec3& p1 = globalPositions[cl.globalVerts[cl.localIndices[t * 3 + 1]]];
        const Vec3& p2 = globalPositions[cl.globalVerts[cl.localIndices[t * 3 + 2]]];
        Vec3 fn = cross(p1 - p0, p2 - p0);
        float len = length(fn);
        if (len > 1e-12f) {
            Vec3 un = fn / len;
            faceNormals.push_back(un);
            avgN += un;
        }
    }

    float avgLen = length(avgN);
    if (faceNormals.empty() || avgLen < 1e-5f) {
        cl.coneValid = false;
        cl.coneCutoff = 1.0f;
        return;
    }

    // Exact Chebyshev minimum bounding normal cone on S^2 (Ritter seed + 12 farthest-point ascent steps)
    // Dramatically tightens coneCutoff & recovers cullable cones on steep cliffs/statues while 100% conservative!
    auto nSphere = computeBoundingSphere(faceNormals);
    Vec3 axis = (length(nSphere.center) > 1e-4f) ? normalize(nSphere.center) : (avgN / avgLen);

    float bestMinDot = -2.0f;
    Vec3 bestAxis = axis;
    for (int iter = 0; iter < 12; ++iter) {
        float minD = 1.0f;
        Vec3 worst = axis;
        for (const Vec3& fn : faceNormals) {
            float d = dot(fn, axis);
            if (d < minD) {
                minD = d;
                worst = fn;
            }
        }
        if (minD > bestMinDot) {
            bestMinDot = minD;
            bestAxis = axis;
        }
        Vec3 tang = worst - axis * minD;
        float tLen = length(tang);
        if (tLen < 1e-6f) break;
        float step = 0.35f / (1.0f + 0.35f * static_cast<float>(iter));
        axis = normalize(axis + (tang / tLen) * step);
    }

    // Final exact verification pass over all face normals -> 100% conservative bound!
    float minDot = 1.0f;
    for (const Vec3& fn : faceNormals) {
        minDot = std::min(minDot, dot(fn, bestAxis));
    }

    if (minDot <= 0.08f) {
        cl.coneValid = false;
        cl.coneCutoff = 1.0f;
    } else {
        cl.coneValid = true;
        cl.coneAxis = bestAxis;
        // sin(halfAngle) = sqrt(1 - cos^2(halfAngle))
        cl.coneCutoff = std::sqrt(std::max(0.0f, 1.0f - minDot * minDot));
    }
}

// Fast spatial + connectivity meshlet partitioner (works for both 3M-tri Level 0 and ~256-tri groups)
inline std::vector<ClusterBuild> partitionIntoClusters(
    const std::vector<Vec3>& globalPositions,
    const std::vector<uint32_t>& triIndices,
    uint32_t maxTris = MAX_CLUSTER_TRIS,
    uint32_t maxVerts = MAX_CLUSTER_VERTS,
    uint32_t lodLevel = 0
) {
    const uint32_t numTris = static_cast<uint32_t>(triIndices.size() / 3);
    if (numTris == 0) return {};

    // Fast path for small sub-meshes (when already <= maxTris)
    if (numTris <= maxTris) {
        // Count unique vertices
        std::vector<uint32_t> uniq;
        uniq.reserve(numTris * 3);
        for (uint32_t v : triIndices) uniq.push_back(v);
        std::sort(uniq.begin(), uniq.end());
        uniq.erase(std::unique(uniq.begin(), uniq.end()), uniq.end());
        if (uniq.size() <= maxVerts) {
            ClusterBuild cl;
            cl.lodLevel = lodLevel;
            cl.globalVerts = std::move(uniq);
            cl.localIndices.resize(numTris * 3);
            for (size_t i = 0; i < triIndices.size(); ++i) {
                auto it = std::lower_bound(cl.globalVerts.begin(), cl.globalVerts.end(), triIndices[i]);
                cl.localIndices[i] = static_cast<uint8_t>(it - cl.globalVerts.begin());
            }
            finalizeClusterBounds(cl, globalPositions);
            return {std::move(cl)};
        }
    }

    // Remap used global vertices into compact local IDs [0..localV-1] so small group calls stay O(numTris)
    std::vector<uint32_t> compactGlobal;
    compactGlobal.reserve(numTris * 3);
    for (uint32_t v : triIndices) compactGlobal.push_back(v);
    std::sort(compactGlobal.begin(), compactGlobal.end());
    compactGlobal.erase(std::unique(compactGlobal.begin(), compactGlobal.end()), compactGlobal.end());
    const uint32_t numVerts = static_cast<uint32_t>(compactGlobal.size());

    const bool isCompactIdentity = (numVerts == globalPositions.size());
    std::vector<uint32_t> localTriVerts(numTris * 3);
    if (isCompactIdentity) {
        localTriVerts = triIndices;
    } else {
        for (size_t i = 0; i < triIndices.size(); ++i) {
            auto it = std::lower_bound(compactGlobal.begin(), compactGlobal.end(), triIndices[i]);
            localTriVerts[i] = static_cast<uint32_t>(it - compactGlobal.begin());
        }
    }

    // Build vertex -> incident triangle CSR
    std::vector<uint32_t> vTriOff(numVerts + 1, 0u);
    for (uint32_t lv : localTriVerts) vTriOff[lv + 1]++;
    for (uint32_t i = 0; i < numVerts; ++i) vTriOff[i + 1] += vTriOff[i];
    std::vector<uint32_t> vTriData(numTris * 3);
    std::vector<uint32_t> vTriCur = vTriOff;
    for (uint32_t t = 0; t < numTris; ++t) {
        vTriData[vTriCur[localTriVerts[t * 3 + 0]]++] = t;
        vTriData[vTriCur[localTriVerts[t * 3 + 1]]++] = t;
        vTriData[vTriCur[localTriVerts[t * 3 + 2]]++] = t;
    }

    // Build triangle -> 3 edge-adjacent neighbors (parallel when large)
    std::vector<uint32_t> triNbr(numTris * 3, INVALID_IDX);
    #pragma omp parallel for schedule(static) if (numTris > 16384)
    for (uint32_t t = 0; t < numTris; ++t) {
        uint32_t tv[3] = {
            localTriVerts[t * 3 + 0],
            localTriVerts[t * 3 + 1],
            localTriVerts[t * 3 + 2]
        };
        for (int e = 0; e < 3; ++e) {
            uint32_t a = tv[e];
            uint32_t b = tv[(e + 1) % 3];
            uint32_t start = vTriOff[a], end = vTriOff[a + 1];
            for (uint32_t k = start; k < end; ++k) {
                uint32_t u = vTriData[k];
                if (u == t) continue;
                uint32_t u0 = localTriVerts[u * 3 + 0];
                uint32_t u1 = localTriVerts[u * 3 + 1];
                uint32_t u2 = localTriVerts[u * 3 + 2];
                if (u0 == b || u1 == b || u2 == b) {
                    triNbr[t * 3 + e] = u;
                    break;
                }
            }
        }
    }

    // Compute triangle centroids and AABB for Morton sorting
    Vec3 minB{1e30f, 1e30f, 1e30f}, maxB{-1e30f, -1e30f, -1e30f};
    std::vector<Vec3> centroids(numTris);
    for (uint32_t t = 0; t < numTris; ++t) {
        const Vec3& p0 = globalPositions[compactGlobal[localTriVerts[t * 3 + 0]]];
        const Vec3& p1 = globalPositions[compactGlobal[localTriVerts[t * 3 + 1]]];
        const Vec3& p2 = globalPositions[compactGlobal[localTriVerts[t * 3 + 2]]];
        Vec3 c = (p0 + p1 + p2) * (1.0f / 3.0f);
        centroids[t] = c;
        minB.x = std::min(minB.x, c.x); minB.y = std::min(minB.y, c.y); minB.z = std::min(minB.z, c.z);
        maxB.x = std::max(maxB.x, c.x); maxB.y = std::max(maxB.y, c.y); maxB.z = std::max(maxB.z, c.z);
    }
    Vec3 ext{
        std::max(maxB.x - minB.x, 1e-5f),
        std::max(maxB.y - minB.y, 1e-5f),
        std::max(maxB.z - minB.z, 1e-5f)
    };
    Vec3 invExt{1.0f / ext.x, 1.0f / ext.y, 1.0f / ext.z};
    float diagScale = length(ext) / std::sqrt(std::max(1.0f, static_cast<float>(numTris) / static_cast<float>(maxTris)));
    float invDiagSq = (diagScale > 1e-6f) ? (1.0f / (diagScale * diagScale)) : 1.0f;

    std::vector<std::pair<uint32_t, uint32_t>> mortonOrder(numTris);
    #pragma omp parallel for schedule(static) if (numTris > 16384)
    for (uint32_t t = 0; t < numTris; ++t) {
        mortonOrder[t] = {morton3D(centroids[t], minB, invExt), t};
    }
    std::sort(mortonOrder.begin(), mortonOrder.end());

    // Balanced cluster sizing for small/medium group re-partitioning (prevents 128 + 15 slivers)
    uint32_t effectiveMaxTris = maxTris;
    if (numTris <= maxTris * 8u) {
        uint32_t k = (numTris + maxTris - 1u) / maxTris;
        effectiveMaxTris = std::min(maxTris, (numTris + k - 1u) / k);
    }

    // Greedy compact connected meshlet growing
    std::vector<uint8_t> triUsed(numTris, 0u);
    std::vector<uint32_t> triOwner(numTris, INVALID_IDX);
    std::vector<uint32_t> vertGen(numVerts, 0u);
    std::vector<uint8_t> vertLocalIdx(numVerts, 0u);
    std::vector<uint32_t> triQueuedGen(numTris, 0u);

    std::vector<ClusterBuild> clusters;
    clusters.reserve((numTris + effectiveMaxTris - 1) / effectiveMaxTris + 16);

    std::vector<uint32_t> frontier;
    frontier.reserve(256);
    std::vector<uint32_t> curTris;
    curTris.reserve(maxTris);

    uint32_t gen = 0;
    size_t seedCursor = 0;

    while (seedCursor < numTris) {
        uint32_t seed = mortonOrder[seedCursor++].second;
        if (triUsed[seed]) continue;

        ++gen;
        frontier.clear();
        curTris.clear();

        ClusterBuild cl;
        cl.lodLevel = lodLevel;
        cl.globalVerts.reserve(128);
        cl.localIndices.reserve(effectiveMaxTris * 3);

        Vec3 centroidSum{0, 0, 0};

        auto addTri = [&](uint32_t t) {
            triUsed[t] = 1u;
            triOwner[t] = static_cast<uint32_t>(clusters.size());
            curTris.push_back(t);
            centroidSum += centroids[t];
            for (int k = 0; k < 3; ++k) {
                uint32_t lv = localTriVerts[t * 3 + k];
                if (vertGen[lv] != gen) {
                    vertGen[lv] = gen;
                    vertLocalIdx[lv] = static_cast<uint8_t>(cl.globalVerts.size());
                    cl.globalVerts.push_back(compactGlobal[lv]);
                }
                cl.localIndices.push_back(vertLocalIdx[lv]);
            }
            for (int e = 0; e < 3; ++e) {
                uint32_t nbr = triNbr[t * 3 + e];
                if (nbr != INVALID_IDX && !triUsed[nbr] && triQueuedGen[nbr] != gen) {
                    triQueuedGen[nbr] = gen;
                    frontier.push_back(nbr);
                }
            }
        };

        addTri(seed);

        while (curTris.size() < effectiveMaxTris) {
            if (frontier.empty()) {
                // If cluster is still small (< 75% full), jump to nearest unused Morton neighbor
                // within a short lookahead to avoid creating tiny orphaned fragments
                if (curTris.size() < (effectiveMaxTris * 3u) / 4u) {
                    Vec3 curC = centroidSum * (1.0f / static_cast<float>(curTris.size()));
                    uint32_t bestJump = INVALID_IDX;
                    float bestDistSq = 1e30f;
                    size_t lookEnd = std::min(static_cast<size_t>(numTris), seedCursor + 256);
                    for (size_t s = seedCursor; s < lookEnd; ++s) {
                        uint32_t cand = mortonOrder[s].second;
                        if (triUsed[cand]) continue;
                        uint32_t newV = 0;
                        for (int k = 0; k < 3; ++k) {
                            if (vertGen[localTriVerts[cand * 3 + k]] != gen) newV++;
                        }
                        if (cl.globalVerts.size() + newV > maxVerts) continue;
                        float d2 = lengthSq(centroids[cand] - curC);
                        if (d2 < bestDistSq) {
                            bestDistSq = d2;
                            bestJump = cand;
                        }
                    }
                    if (bestJump != INVALID_IDX && bestDistSq * invDiagSq < 4.0f) {
                        addTri(bestJump);
                        continue;
                    }
                }
                break;
            }

            Vec3 curC = centroidSum * (1.0f / static_cast<float>(curTris.size()));
            size_t bestPos = frontier.size();
            float bestScore = -1e30f;

            for (size_t i = 0; i < frontier.size(); ++i) {
                uint32_t cand = frontier[i];
                if (triUsed[cand]) continue;

                uint32_t shared = 0;
                for (int k = 0; k < 3; ++k) {
                    if (vertGen[localTriVerts[cand * 3 + k]] == gen) shared++;
                }
                uint32_t newVerts = 3 - shared;
                if (cl.globalVerts.size() + newVerts > maxVerts) continue;

                float distSq = lengthSq(centroids[cand] - curC) * invDiagSq;
                // Strongly reward sharing 2-3 verts (compact interior closure) + spatial roundness
                float score = static_cast<float>(shared) * 2.5f - distSq * 1.35f;
                if (shared == 3) score += 8.0f;
                if (score > bestScore) {
                    bestScore = score;
                    bestPos = i;
                }
            }

            if (bestPos == frontier.size()) break;

            uint32_t chosen = frontier[bestPos];
            frontier[bestPos] = frontier.back();
            frontier.pop_back();
            addTri(chosen);
        }

        // Check if this is a small leftover fragment (< 56 tris) that can merge into an adjacent cluster
        bool merged = false;
        if (curTris.size() < 56 && !clusters.empty()) {
            // Find adjacent cluster with enough space
            for (uint32_t t : curTris) {
                if (merged) break;
                for (int e = 0; e < 3; ++e) {
                    uint32_t nbr = triNbr[t * 3 + e];
                    if (nbr == INVALID_IDX || triOwner[nbr] == INVALID_IDX ||
                        triOwner[nbr] >= clusters.size()) continue;
                    uint32_t targetId = triOwner[nbr];
                    ClusterBuild& dst = clusters[targetId];
                    if (dst.localIndices.size() / 3 + curTris.size() > maxTris) continue;

                    // Test merged vertex count
                    std::vector<uint32_t> mergedVerts = dst.globalVerts;
                    std::vector<uint8_t> newIdx;
                    newIdx.reserve(curTris.size() * 3);
                    bool fits = true;
                    for (uint32_t ct : curTris) {
                        for (int k = 0; k < 3; ++k) {
                            uint32_t gv = compactGlobal[localTriVerts[ct * 3 + k]];
                            auto it = std::find(mergedVerts.begin(), mergedVerts.end(), gv);
                            if (it == mergedVerts.end()) {
                                if (mergedVerts.size() >= maxVerts) { fits = false; break; }
                                newIdx.push_back(static_cast<uint8_t>(mergedVerts.size()));
                                mergedVerts.push_back(gv);
                            } else {
                                newIdx.push_back(static_cast<uint8_t>(it - mergedVerts.begin()));
                            }
                        }
                        if (!fits) break;
                    }
                    if (fits) {
                        dst.globalVerts = std::move(mergedVerts);
                        dst.localIndices.insert(dst.localIndices.end(), newIdx.begin(), newIdx.end());
                        for (uint32_t ct : curTris) triOwner[ct] = targetId;
                        merged = true;
                        break;
                    }
                }
            }
        }

        if (!merged) {
            clusters.push_back(std::move(cl));
        }
    }

    // Finalize tight cull spheres & normal cones (in parallel for large levels)
    #pragma omp parallel for schedule(static) if (clusters.size() > 64)
    for (size_t i = 0; i < clusters.size(); ++i) {
        finalizeClusterBounds(clusters[i], globalPositions);
    }

    return clusters;
}

} // namespace vgm
