// 修改自 webgpu-virtual-mesh（Apache-2.0，https://github.com/ericflo/webgpu-virtual-mesh，commit 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167）；
// 由 feng3d 贡献者于 2026-12-16 vendor 到 feng3d 离线资产管线（仅添加本来源/修改声明，算法与实现未改动）；详见 THIRD_PARTY_NOTICES.md。
#pragma once

#include "vgm_format.hpp"
#include <array>
#include <cmath>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

namespace vgm {

struct SourceMesh {
    std::vector<Vec3> positions;
    std::vector<Vec3> normals;
    std::vector<Vec2> uvs;     // optional: populated when hasUvs == true
    std::vector<float> cavity; // [0..1], 0 = deep crevice, 1 = exposed ridge
    std::vector<uint32_t> indices; // 3 * triCount
    bool hasUvs = false;
};

// Fast deterministic 3D gradient/value noise (zero external dependencies)
namespace noise {

inline uint32_t hash3(int32_t x, int32_t y, int32_t z) {
    uint32_t h = static_cast<uint32_t>(x) * 374761393u +
                 static_cast<uint32_t>(y) * 668265263u +
                 static_cast<uint32_t>(z) * 2147483647u;
    h = (h ^ (h >> 13)) * 1274126177u;
    return h ^ (h >> 16);
}

inline float gradDot(uint32_t h, float dx, float dy, float dz) {
    // 12 Perlin gradient directions
    switch (h & 15u) {
        case 0:  return  dx + dy;
        case 1:  return -dx + dy;
        case 2:  return  dx - dy;
        case 3:  return -dx - dy;
        case 4:  return  dx + dz;
        case 5:  return -dx + dz;
        case 6:  return  dx - dz;
        case 7:  return -dx - dz;
        case 8:  return  dy + dz;
        case 9:  return -dy + dz;
        case 10: return  dy - dz;
        case 11: return -dy - dz;
        case 12: return  dx + dy;
        case 13: return -dx + dy;
        case 14: return  dy - dz;
        default: return -dy - dz;
    }
}

inline float fade(float t) {
    return t * t * t * (t * (t * 6.0f - 15.0f) + 10.0f);
}

inline float lerp(float a, float b, float t) {
    return a + (b - a) * t;
}

inline float perlin3(float x, float y, float z) {
    int32_t xi = static_cast<int32_t>(std::floor(x));
    int32_t yi = static_cast<int32_t>(std::floor(y));
    int32_t zi = static_cast<int32_t>(std::floor(z));
    float xf = x - static_cast<float>(xi);
    float yf = y - static_cast<float>(yi);
    float zf = z - static_cast<float>(zi);

    float u = fade(xf);
    float v = fade(yf);
    float w = fade(zf);

    float n000 = gradDot(hash3(xi,     yi,     zi    ), xf,     yf,     zf    );
    float n100 = gradDot(hash3(xi + 1, yi,     zi    ), xf - 1, yf,     zf    );
    float n010 = gradDot(hash3(xi,     yi + 1, zi    ), xf,     yf - 1, zf    );
    float n110 = gradDot(hash3(xi + 1, yi + 1, zi    ), xf - 1, yf - 1, zf    );
    float n001 = gradDot(hash3(xi,     yi,     zi + 1), xf,     yf,     zf - 1);
    float n101 = gradDot(hash3(xi + 1, yi,     zi + 1), xf - 1, yf,     zf - 1);
    float n011 = gradDot(hash3(xi,     yi + 1, zi + 1), xf,     yf - 1, zf - 1);
    float n111 = gradDot(hash3(xi + 1, yi + 1, zi + 1), xf - 1, yf - 1, zf - 1);

    float nx00 = lerp(n000, n100, u);
    float nx10 = lerp(n010, n110, u);
    float nx01 = lerp(n001, n101, u);
    float nx11 = lerp(n011, n111, u);

    float nxy0 = lerp(nx00, nx10, v);
    float nxy1 = lerp(nx01, nx11, v);
    return lerp(nxy0, nxy1, w);
}

inline float fbm3(float x, float y, float z, int octaves, float lac = 2.05f, float gain = 0.5f) {
    float sum = 0.0f;
    float amp = 0.5f;
    float freq = 1.0f;
    for (int i = 0; i < octaves; ++i) {
        sum += amp * perlin3(x * freq, y * freq, z * freq);
        freq *= lac;
        amp *= gain;
    }
    return sum;
}

inline float ridged3(float x, float y, float z, int octaves, float lac = 2.12f, float gain = 0.52f) {
    float sum = 0.0f;
    float amp = 0.5f;
    float freq = 1.0f;
    float weight = 1.0f;
    for (int i = 0; i < octaves; ++i) {
        float n = 1.0f - std::abs(perlin3(x * freq, y * freq, z * freq));
        n = n * n * weight;
        weight = std::clamp(n * 1.85f, 0.15f, 1.0f);
        sum += n * amp;
        freq *= lac;
        amp *= gain;
    }
    return sum;
}

inline float smoothstep(float e0, float e1, float x) {
    float t = std::clamp((x - e0) / (e1 - e0), 0.0f, 1.0f);
    return t * t * (3.0f - 2.0f * t);
}

inline float terrace(float v, float steps, float sharpness) {
    float s = v * steps;
    float f = std::floor(s);
    float frac = s - f;
    float smoothFrac = smoothstep(0.5f - sharpness, 0.5f + sharpness, frac);
    return (f + smoothFrac) / steps;
}

} // namespace noise

// Compute area-weighted vertex normals and multi-scale cavity/AO attribute
inline void computeNormalsAndCavity(SourceMesh& mesh) {
    const size_t nv = mesh.positions.size();
    const size_t nt = mesh.indices.size() / 3;
    mesh.normals.assign(nv, {0.0f, 0.0f, 0.0f});

    for (size_t t = 0; t < nt; ++t) {
        uint32_t i0 = mesh.indices[t * 3 + 0];
        uint32_t i1 = mesh.indices[t * 3 + 1];
        uint32_t i2 = mesh.indices[t * 3 + 2];
        const Vec3& p0 = mesh.positions[i0];
        const Vec3& p1 = mesh.positions[i1];
        const Vec3& p2 = mesh.positions[i2];
        Vec3 fn = cross(p1 - p0, p2 - p0); // area-weighted face normal
        mesh.normals[i0] += fn;
        mesh.normals[i1] += fn;
        mesh.normals[i2] += fn;
    }

    #pragma omp parallel for schedule(static)
    for (size_t i = 0; i < nv; ++i) {
        mesh.normals[i] = normalize(mesh.normals[i]);
    }

    // Compute 1-ring mean-curvature cavity/AO (bright ridges, dark recessed crevices)
    std::vector<Vec3> nbrSum(nv, {0.0f, 0.0f, 0.0f});
    std::vector<uint32_t> nbrCount(nv, 0u);
    std::vector<float> avgEdgeLen(nv, 0.0f);

    for (size_t t = 0; t < nt; ++t) {
        uint32_t idx[3] = {
            mesh.indices[t * 3 + 0],
            mesh.indices[t * 3 + 1],
            mesh.indices[t * 3 + 2]
        };
        for (int e = 0; e < 3; ++e) {
            uint32_t a = idx[e];
            uint32_t b = idx[(e + 1) % 3];
            float len = length(mesh.positions[b] - mesh.positions[a]);
            nbrSum[a] += mesh.positions[b];
            nbrCount[a] += 1;
            avgEdgeLen[a] += len;
        }
    }

    // Preserve any existing macro AO hint blended with geometric micro-curvature
    bool hasHint = (mesh.cavity.size() == nv);
    if (!hasHint) mesh.cavity.assign(nv, 0.5f);

    #pragma omp parallel for schedule(static)
    for (size_t i = 0; i < nv; ++i) {
        float microCav = 0.5f;
        if (nbrCount[i] > 0) {
            float invC = 1.0f / static_cast<float>(nbrCount[i]);
            Vec3 avgPos = nbrSum[i] * invC;
            float eLen = std::max(avgEdgeLen[i] * invC, 1e-6f);
            // Positive dot = convex ridge/peak, negative dot = concave crevice
            float curv = dot(mesh.positions[i] - avgPos, mesh.normals[i]) / eLen;
            microCav = std::clamp(0.5f + curv * 1.4f, 0.0f, 1.0f);
        }
        if (hasHint) {
            mesh.cavity[i] = std::clamp(mesh.cavity[i] * 0.65f + microCav * 0.35f, 0.0f, 1.0f);
        } else {
            mesh.cavity[i] = microCav;
        }
    }
}

// O(1) closed cube-sphere vertex indexing (exact V = 6*N^2 + 2, zero seam duplicates)
inline uint32_t cubeSurfaceVertexId(uint32_t ix, uint32_t iy, uint32_t iz, uint32_t N) {
    const uint32_t faceSize = (N + 1) * (N + 1);
    if (iz == 0) {
        return iy * (N + 1) + ix;
    }
    if (iz == N) {
        return faceSize + iy * (N + 1) + ix;
    }
    // Interior Z-slice: 4*N perimeter vertices
    uint32_t sliceBase = 2 * faceSize + (iz - 1) * (4 * N);
    if (iy == 0 && ix < N) return sliceBase + ix;
    if (ix == N && iy < N) return sliceBase + N + iy;
    if (iy == N && ix > 0) return sliceBase + 2 * N + (N - ix);
    // ix == 0 && iy > 0
    return sliceBase + 3 * N + (N - iy);
}

// Preset 1: "Basalt Citadel & Carved Caldera" (~3.15M triangles at N=512, 100% closed manifold)
inline SourceMesh generateBasaltCitadel(uint32_t N = 512) {
    SourceMesh mesh;
    const uint32_t nv = 6 * N * N + 2;
    const uint32_t nt = 12 * N * N;
    mesh.positions.resize(nv);
    mesh.cavity.resize(nv);
    mesh.indices.reserve(nt * 3);

    // Helper: map cube integer grid coordinate to smooth spherified unit direction
    auto gridToSphere = [N](uint32_t ix, uint32_t iy, uint32_t iz) -> Vec3 {
        float fx = (static_cast<float>(ix) / static_cast<float>(N)) * 2.0f - 1.0f;
        float fy = (static_cast<float>(iy) / static_cast<float>(N)) * 2.0f - 1.0f;
        float fz = (static_cast<float>(iz) / static_cast<float>(N)) * 2.0f - 1.0f;
        // Analytical cube-to-sphere mapping (more uniform triangle areas than normalize)
        float x2 = fx * fx, y2 = fy * fy, z2 = fz * fz;
        Vec3 s{
            fx * std::sqrt(std::max(0.0f, 1.0f - y2 * 0.5f - z2 * 0.5f + (y2 * z2) / 3.0f)),
            fy * std::sqrt(std::max(0.0f, 1.0f - z2 * 0.5f - x2 * 0.5f + (z2 * x2) / 3.0f)),
            fz * std::sqrt(std::max(0.0f, 1.0f - x2 * 0.5f - y2 * 0.5f + (x2 * y2) / 3.0f))
        };
        return normalize(s);
    };

    // Store base unit directions for all vertices
    std::vector<Vec3> baseDirs(nv);
    for (uint32_t iy = 0; iy <= N; ++iy) {
        for (uint32_t ix = 0; ix <= N; ++ix) {
            baseDirs[cubeSurfaceVertexId(ix, iy, 0, N)] = gridToSphere(ix, iy, 0);
            baseDirs[cubeSurfaceVertexId(ix, iy, N, N)] = gridToSphere(ix, iy, N);
        }
    }
    for (uint32_t iz = 1; iz < N; ++iz) {
        for (uint32_t k = 0; k < N; ++k) {
            baseDirs[cubeSurfaceVertexId(k, 0, iz, N)]     = gridToSphere(k, 0, iz);
            baseDirs[cubeSurfaceVertexId(N, k, iz, N)]     = gridToSphere(N, k, iz);
            baseDirs[cubeSurfaceVertexId(N - k, N, iz, N)] = gridToSphere(N - k, N, iz);
            baseDirs[cubeSurfaceVertexId(0, N - k, iz, N)] = gridToSphere(0, N - k, iz);
        }
    }

    // Build outward CCW faces on all 6 cube sides
    auto emitFace = [&](auto getId) {
        for (uint32_t v = 0; v < N; ++v) {
            for (uint32_t u = 0; u < N; ++u) {
                uint32_t i00 = getId(u,     v    );
                uint32_t i10 = getId(u + 1, v    );
                uint32_t i11 = getId(u + 1, v + 1);
                uint32_t i01 = getId(u,     v + 1);
                // Alternating diagonal reduces directional shading anisotropy
                if (((u + v) & 1u) == 0u) {
                    mesh.indices.push_back(i00);
                    mesh.indices.push_back(i10);
                    mesh.indices.push_back(i11);
                    mesh.indices.push_back(i00);
                    mesh.indices.push_back(i11);
                    mesh.indices.push_back(i01);
                } else {
                    mesh.indices.push_back(i00);
                    mesh.indices.push_back(i10);
                    mesh.indices.push_back(i01);
                    mesh.indices.push_back(i10);
                    mesh.indices.push_back(i11);
                    mesh.indices.push_back(i01);
                }
            }
        }
    };

    // Verified outward CCW for right-handed XYZ:
    emitFace([N](uint32_t u, uint32_t v) { return cubeSurfaceVertexId(u, v, N, N); });           // +Z
    emitFace([N](uint32_t u, uint32_t v) { return cubeSurfaceVertexId(N - u, v, 0, N); });       // -Z
    emitFace([N](uint32_t u, uint32_t v) { return cubeSurfaceVertexId(N, v, N - u, N); });       // +X
    emitFace([N](uint32_t u, uint32_t v) { return cubeSurfaceVertexId(0, v, u, N); });           // -X
    emitFace([N](uint32_t u, uint32_t v) { return cubeSurfaceVertexId(u, N, N - v, N); });       // +Y
    emitFace([N](uint32_t u, uint32_t v) { return cubeSurfaceVertexId(u, 0, v, N); });           // -Y

    // Sculpt rich multi-scale basalt spire / carved citadel monolith in parallel
    #pragma omp parallel for schedule(static)
    for (size_t i = 0; i < nv; ++i) {
        const Vec3 d = baseDirs[i];
        const float theta = std::atan2(d.z, d.x);
        const float horiz = std::sqrt(d.x * d.x + d.z * d.z);

        // Domain warp for organic geological folding & overhanging crags
        Vec3 warp{
            noise::fbm3(d.x * 2.4f + 3.1f, d.y * 2.4f - 1.7f, d.z * 2.4f + 5.2f, 3),
            noise::fbm3(d.x * 2.4f - 4.3f, d.y * 2.4f + 2.8f, d.z * 2.4f - 2.1f, 3),
            noise::fbm3(d.x * 2.4f + 1.9f, d.y * 2.4f + 6.4f, d.z * 2.4f + 0.7f, 3)
        };
        Vec3 wp = d + warp * 0.22f;

        // 1. Macro Citadel Silhouette:
        //    - Broad terraced caldera plateau around equator
        //    - Towering asymmetric fluted cathedral spire rising toward +Y
        //    - Twin outer sentinel bastions + radial canyon clefts
        //    - Tapered fractured crystalline underside below -Y
        float upperMask = noise::smoothstep(-0.20f, 0.28f, d.y);
        float lowerMask = 1.0f - upperMask;

        // Angular basalt buttresses (7 asymmetric ribs around the citadel)
        float ribWave = 0.5f + 0.5f * std::cos(theta * 7.0f + warp.y * 2.2f);
        float secondaryRib = 0.5f + 0.5f * std::cos(theta * 21.0f - d.y * 4.5f);
        float canyonCut = std::pow(std::abs(std::sin(theta * 3.0f + 0.45f + warp.x * 1.4f)), 0.45f);

        // Ridged multifractal alpine mountain peaks (macro + meso)
        float ridgeMacro = noise::ridged3(wp.x * 1.9f + 1.2f, wp.y * 1.6f, wp.z * 1.9f - 0.8f, 6);
        float ridgeFine  = noise::ridged3(wp.x * 9.5f - 2.1f, wp.y * 11.0f + 0.9f, wp.z * 9.5f + 3.4f, 4);
        float microChisel = noise::fbm3(d.x * 38.0f + warp.x * 3.0f,
                                        d.y * 44.0f + warp.y * 3.0f,
                                        d.z * 38.0f + warp.z * 3.0f, 4, 2.15f, 0.52f);
        float ultraDetail = noise::perlin3(d.x * 145.0f, d.y * 145.0f, d.z * 145.0f) * 0.0045f +
                            noise::perlin3(d.x * 260.0f, d.y * 260.0f, d.z * 260.0f) * 0.0022f;

        // Central towering stepped spire
        float poleProximity = noise::smoothstep(0.35f, 0.99f, d.y);
        float spireHeight = std::pow(poleProximity, 1.35f) * (2.65f + 0.55f * ribWave);
        float spireSteps = noise::terrace(spireHeight * 0.35f, 11.0f, 0.16f) * 2.85f;

        // Stepped amphitheater terraces on mid-slopes
        float midSlope = noise::smoothstep(-0.15f, 0.45f, d.y) * (1.0f - noise::smoothstep(0.55f, 0.92f, d.y));
        float strataSteps = noise::terrace(ridgeMacro * 0.85f + 0.2f * ribWave, 9.0f, 0.14f);

        // Vertical basalt prism fluting on steep walls
        float columnFlute = (0.5f + 0.5f * std::cos(theta * 56.0f + warp.z * 4.0f)) *
                            noise::smoothstep(0.25f, 0.85f, horiz) * 0.048f;

        // Carved architectural crown notches near the summit
        float crownRing = noise::smoothstep(0.68f, 0.78f, d.y) * (1.0f - noise::smoothstep(0.82f, 0.90f, d.y));
        float crownCarving = crownRing * (0.5f + 0.5f * std::cos(theta * 28.0f)) * 0.095f;

        // Underside stalactite crystal keel
        float keel = lowerMask * (0.55f + 0.45f * noise::ridged3(d.x * 3.4f, d.y * 2.2f, d.z * 3.4f, 5));

        // Combine radial scale
        float radius = 2.65f;
        radius += upperMask * (
            0.95f * strataSteps * canyonCut +
            0.42f * ridgeMacro +
            0.22f * midSlope * ribWave +
            0.14f * ridgeFine +
            columnFlute +
            crownCarving +
            0.032f * secondaryRib * upperMask
        );
        radius -= lowerMask * (0.65f - 0.52f * keel) * (0.35f + 0.65f * std::abs(d.y));
        radius += microChisel * 0.042f + ultraDetail;

        // Non-uniform sculpt stretch (dramatic vertical spire + broad basalt rim)
        Vec3 pos = d * radius;
        pos.y = pos.y * 0.82f + spireSteps * 0.72f + upperMask * (0.35f * ridgeMacro - 0.18f);
        // Subtle tangential cliff overhang warp on upper cliffs
        float overhang = midSlope * (ridgeMacro - 0.45f) * 0.24f;
        pos.x += warp.x * overhang;
        pos.z += warp.z * overhang;

        mesh.positions[i] = pos;

        // Macro cavity/AO hint: crevices, canyon bottoms, and shadowed undersides darker; ridges & terraced rims brighter
        float macroAo = 0.28f + 0.44f * std::clamp(ridgeMacro * canyonCut, 0.0f, 1.0f) +
                        0.18f * std::clamp(ridgeFine, 0.0f, 1.0f) +
                        0.14f * upperMask +
                        0.08f * (columnFlute / 0.048f) -
                        0.15f * lowerMask;
        mesh.cavity[i] = std::clamp(macroAo, 0.04f, 0.98f);
    }

    computeNormalsAndCavity(mesh);
    return mesh;
}

// Preset 2: "Obsidian Carved Reliquary" (genus-1 braided fluted ceremonial torus, ~2.36M tris)
inline SourceMesh generateObsidianReliquary(uint32_t U = 1536, uint32_t V = 768) {
    SourceMesh mesh;
    const uint32_t nv = U * V;
    const uint32_t nt = 2 * U * V;
    mesh.positions.resize(nv);
    mesh.cavity.resize(nv);
    mesh.indices.reserve(nt * 3);

    constexpr float PI = 3.14159265358979323846f;
    constexpr float TAU = 2.0f * PI;

    #pragma omp parallel for schedule(static)
    for (uint32_t iu = 0; iu < U; ++iu) {
        float u = (static_cast<float>(iu) / static_cast<float>(U)) * TAU;
        float cu = std::cos(u), su = std::sin(u);

        // Subtle sculptural 3-lobe undulation in major ring (trefoil wave)
        float majorR = 3.15f + 0.26f * std::cos(3.0f * u);
        float zWave  = 0.34f * std::sin(3.0f * u);

        // Approximate tangent frame along undulating major ring
        float dMajorR = -0.78f * std::sin(3.0f * u);
        float dZWave  =  1.02f * std::cos(3.0f * u);
        Vec3 center{majorR * cu, zWave, majorR * su};
        Vec3 tang = normalize({
            dMajorR * cu - majorR * su,
            dZWave,
            dMajorR * su + majorR * cu
        });
        Vec3 upRef{0.0f, 1.0f, 0.0f};
        Vec3 radOut = normalize(cross(upRef, tang));
        Vec3 binorm = normalize(cross(tang, radOut));

        for (uint32_t iv = 0; iv < V; ++iv) {
            float v = (static_cast<float>(iv) / static_cast<float>(V)) * TAU;
            // Helical twist around ring
            float twistedV = v + 2.0f * u;
            float cv = std::cos(v), sv = std::sin(v);
            Vec3 nDir = radOut * cv + binorm * sv;

            // Braided 5-rib macro profile
            float braid = std::cos(5.0f * twistedV);
            float braidSharp = std::pow(0.5f + 0.5f * braid, 1.6f);

            // 24 carved ceremonial architectural bays around the circumference
            float bayWave = std::cos(24.0f * u);
            float bayBevel = noise::smoothstep(-0.35f, 0.35f, bayWave);

            // Recessed filigree diamond knurling inside bays
            float latticeA = std::abs(std::sin(72.0f * u + 18.0f * twistedV));
            float latticeB = std::abs(std::sin(72.0f * u - 18.0f * twistedV));
            float filigree = std::min(latticeA, latticeB);
            float filigreeCarve = (1.0f - bayBevel) * noise::smoothstep(0.08f, 0.42f, filigree) * 0.055f;

            // Fine longitudinal fluting along raised ribs
            float ribFlute = bayBevel * (0.5f + 0.5f * std::cos(40.0f * twistedV)) * 0.028f;

            // Organic mineral fracture & hand-chiseled micro-grain in 3D space
            Vec3 approxP = center + nDir * 1.15f;
            float chisel = noise::ridged3(approxP.x * 3.8f, approxP.y * 3.8f, approxP.z * 3.8f, 4) * 0.036f;
            float microGrain = noise::perlin3(approxP.x * 42.0f, approxP.y * 42.0f, approxP.z * 42.0f) * 0.008f +
                               noise::perlin3(approxP.x * 95.0f, approxP.y * 95.0f, approxP.z * 95.0f) * 0.0035f;

            float minorR = 1.02f + 0.24f * braidSharp + 0.065f * bayBevel +
                           filigreeCarve + ribFlute + chisel + microGrain;

            uint32_t idx = iu * V + iv;
            mesh.positions[idx] = center + nDir * minorR;

            float ao = 0.22f + 0.38f * braidSharp + 0.20f * bayBevel +
                       0.16f * (filigreeCarve / 0.055f) + 0.08f * (chisel / 0.036f);
            mesh.cavity[idx] = std::clamp(ao, 0.05f, 0.98f);
        }
    }

    // Outward CCW winding on torus
    for (uint32_t iu = 0; iu < U; ++iu) {
        uint32_t iuNext = (iu + 1) % U;
        for (uint32_t iv = 0; iv < V; ++iv) {
            uint32_t ivNext = (iv + 1) % V;
            uint32_t i00 = iu * V + iv;
            uint32_t i10 = iuNext * V + iv;
            uint32_t i11 = iuNext * V + ivNext;
            uint32_t i01 = iu * V + ivNext;
            mesh.indices.push_back(i00);
            mesh.indices.push_back(i01);
            mesh.indices.push_back(i11);
            mesh.indices.push_back(i00);
            mesh.indices.push_back(i11);
            mesh.indices.push_back(i10);
        }
    }

    // Check signed volume and flip winding if inverted
    double signedVol6 = 0.0;
    for (size_t t = 0; t < nt; ++t) {
        const Vec3& a = mesh.positions[mesh.indices[t * 3 + 0]];
        const Vec3& b = mesh.positions[mesh.indices[t * 3 + 1]];
        const Vec3& c = mesh.positions[mesh.indices[t * 3 + 2]];
        signedVol6 += static_cast<double>(dot(a, cross(b, c)));
    }
    if (signedVol6 < 0.0) {
        for (size_t t = 0; t < nt; ++t) {
            std::swap(mesh.indices[t * 3 + 1], mesh.indices[t * 3 + 2]);
        }
    }

    computeNormalsAndCavity(mesh);
    return mesh;
}

// Optional Wavefront OBJ loader so arbitrary external meshes can be compiled too
inline SourceMesh loadObjMesh(const std::string& path) {
    SourceMesh mesh;
    std::ifstream in(path);
    if (!in) {
        throw std::runtime_error("Failed to open OBJ file: " + path);
    }
    std::string line;
    while (std::getline(in, line)) {
        if (line.size() < 2) continue;
        if (line[0] == 'v' && line[1] == ' ') {
            std::istringstream ss(line.substr(2));
            Vec3 p;
            ss >> p.x >> p.y >> p.z;
            mesh.positions.push_back(p);
        } else if (line[0] == 'f' && line[1] == ' ') {
            std::istringstream ss(line.substr(2));
            std::vector<uint32_t> face;
            std::string tok;
            while (ss >> tok) {
                size_t slash = tok.find('/');
                int idx = std::stoi(slash == std::string::npos ? tok : tok.substr(0, slash));
                if (idx < 0) idx = static_cast<int>(mesh.positions.size()) + idx + 1;
                face.push_back(static_cast<uint32_t>(idx - 1));
            }
            for (size_t k = 1; k + 1 < face.size(); ++k) {
                mesh.indices.push_back(face[0]);
                mesh.indices.push_back(face[k]);
                mesh.indices.push_back(face[k + 1]);
            }
        }
    }
    computeNormalsAndCavity(mesh);
    return mesh;
}

// Fast binary `.vmesh2` loader supporting real photogrammetry UV maps + baked ARM AO and raw laser scans
inline SourceMesh loadVmesh2(const std::string& path) {
    std::ifstream in(path, std::ios::binary);
    if (!in) throw std::runtime_error("Failed to open .vmesh2: " + path);

    char magic[4] = {};
    in.read(magic, 4);
    if (std::memcmp(magic, "VMS2", 4) != 0) {
        throw std::runtime_error("Invalid .vmesh2 magic in " + path);
    }
    uint32_t flags = 0, nv = 0, nt = 0;
    in.read(reinterpret_cast<char*>(&flags), 4);
    in.read(reinterpret_cast<char*>(&nv), 4);
    in.read(reinterpret_cast<char*>(&nt), 4);

    SourceMesh mesh;
    mesh.hasUvs = (flags & 1u) != 0u;
    mesh.positions.resize(nv);
    mesh.normals.resize(nv);
    mesh.uvs.resize(nv);
    mesh.cavity.resize(nv);
    mesh.indices.resize(static_cast<size_t>(nt) * 3u);

    in.read(reinterpret_cast<char*>(mesh.positions.data()), static_cast<std::streamsize>(nv * sizeof(Vec3)));
    in.read(reinterpret_cast<char*>(mesh.normals.data()), static_cast<std::streamsize>(nv * sizeof(Vec3)));
    in.read(reinterpret_cast<char*>(mesh.uvs.data()), static_cast<std::streamsize>(nv * sizeof(Vec2)));
    in.read(reinterpret_cast<char*>(mesh.cavity.data()), static_cast<std::streamsize>(nv * sizeof(float)));
    in.read(reinterpret_cast<char*>(mesh.indices.data()), static_cast<std::streamsize>(nt * 3ull * sizeof(uint32_t)));

    if (!mesh.hasUvs) {
        computeNormalsAndCavity(mesh);
    } else {
        #pragma omp parallel for schedule(static)
        for (size_t i = 0; i < nv; ++i) {
            mesh.normals[i] = normalize(mesh.normals[i]);
            mesh.cavity[i] = std::clamp(mesh.cavity[i], 0.08f, 0.98f);
        }
    }
    return mesh;
}

} // namespace vgm
