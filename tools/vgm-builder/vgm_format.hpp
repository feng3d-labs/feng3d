// 修改自 webgpu-virtual-mesh（Apache-2.0，https://github.com/ericflo/webgpu-virtual-mesh，commit 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167）；
// 由 feng3d 贡献者于 2026-12-16 vendor 到 feng3d 离线资产管线（仅添加本来源/修改声明，算法与实现未改动）；详见 THIRD_PARTY_NOTICES.md。
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>

namespace vgm {

constexpr uint32_t VGM_MAGIC = 0x334D4756u; // "VGM3" little-endian
constexpr uint32_t VGM_VERSION = 3u;
constexpr uint32_t VGM_FLAG_PHOTOGRAMMETRY = 3u; // Real CC0 Photogrammetry multi-instance rock/cliff
constexpr uint32_t VGM_FLAG_HAS_UVS = 8u;        // Per-vertex float16x2 UV word appended to each vertex!
constexpr uint32_t VGM_FLAG_BITPACKED = 16u;     // O(1) bit-packed GPU pool + pre-encoded VMZ8 wire pages!
constexpr uint32_t VMZ8_MAGIC = 0x385A4D56u;     // "VMZ8" Edgebreaker CLRESB + seam-zippered predictive meshlet blob
constexpr uint32_t INVALID_PAGE = 0xFFFFu;
constexpr uint32_t INVALID_GROUP = 0xFFFFFFFFu;
constexpr uint32_t MAX_CLUSTER_TRIS = 128u;
constexpr uint32_t MAX_CLUSTER_VERTS = 255u; // <=255 guarantees Edge-FIFO back-ref (hwm - v) in [1..255] never aliases 0!
constexpr uint32_t DEFAULT_MAX_PAGE_BYTES = 16384u; // 16 KB fine-grained GPU pool slot stride (2x more slots + tighter spatial culling!)

struct Vec2 {
    float u = 0.0f, v = 0.0f;
    Vec2() = default;
    Vec2(float u_, float v_) : u(u_), v(v_) {}
    Vec2 operator+(const Vec2& o) const { return {u + o.u, v + o.v}; }
    Vec2 operator-(const Vec2& o) const { return {u - o.u, v - o.v}; }
    Vec2 operator*(float s) const { return {u * s, v * s}; }
};

inline uint16_t floatToHalfBits(float val) {
    uint32_t bits = 0;
    std::memcpy(&bits, &val, sizeof(bits));
    uint32_t sign = (bits >> 16) & 0x8000u;
    int32_t exp = static_cast<int32_t>((bits >> 23) & 0xFFu) - 127 + 15;
    uint32_t mant = bits & 0x7FFFFFu;
    if (exp <= 0) {
        if (exp < -10) return static_cast<uint16_t>(sign);
        mant = (mant | 0x800000u) >> (1 - exp);
        return static_cast<uint16_t>(sign | ((mant + 0x1000u) >> 13));
    }
    if (exp >= 31) return static_cast<uint16_t>(sign | 0x7BFFu);
    return static_cast<uint16_t>(sign | (static_cast<uint32_t>(exp) << 10) | ((mant + 0x1000u) >> 13));
}

inline uint32_t packHalf2x16(const Vec2& uv) {
    return static_cast<uint32_t>(floatToHalfBits(uv.u)) |
           (static_cast<uint32_t>(floatToHalfBits(uv.v)) << 16);
}

struct Vec3 {
    float x = 0.0f, y = 0.0f, z = 0.0f;
    Vec3() = default;
    Vec3(float x_, float y_, float z_) : x(x_), y(y_), z(z_) {}
    Vec3 operator+(const Vec3& o) const { return {x + o.x, y + o.y, z + o.z}; }
    Vec3 operator-(const Vec3& o) const { return {x - o.x, y - o.y, z - o.z}; }
    Vec3 operator*(float s) const { return {x * s, y * s, z * s}; }
    Vec3 operator/(float s) const { return {x / s, y / s, z / s}; }
    Vec3& operator+=(const Vec3& o) { x += o.x; y += o.y; z += o.z; return *this; }
    Vec3& operator-=(const Vec3& o) { x -= o.x; y -= o.y; z -= o.z; return *this; }
    Vec3& operator*=(float s) { x *= s; y *= s; z *= s; return *this; }
};

inline float dot(const Vec3& a, const Vec3& b) {
    return a.x * b.x + a.y * b.y + a.z * b.z;
}

inline Vec3 cross(const Vec3& a, const Vec3& b) {
    return {
        a.y * b.z - a.z * b.y,
        a.z * b.x - a.x * b.z,
        a.x * b.y - a.y * b.x
    };
}

inline float lengthSq(const Vec3& v) { return dot(v, v); }
inline float length(const Vec3& v) { return std::sqrt(lengthSq(v)); }
inline Vec3 normalize(const Vec3& v) {
    float len = length(v);
    if (len > 1e-12f) return v / len;
    return {0.0f, 1.0f, 0.0f};
}

struct Sphere {
    Vec3 center;
    float radius = 0.0f;
};

// Binary on-disk structs (100% matched in TypeScript & WGSL)
#pragma pack(push, 1)

struct FileHeader {
    uint32_t magic = VGM_MAGIC;
    uint32_t version = VGM_VERSION;
    uint32_t flags = 0;
    uint32_t totalClusters = 0;

    uint32_t totalPages = 0;
    uint32_t rootPageCount = 1;
    uint32_t maxLodLevel = 0;
    uint32_t sourceTriangleCount = 0;

    uint32_t sourceVertexCount = 0;
    uint32_t totalDagTriangles = 0;
    uint32_t maxPageBytes = DEFAULT_MAX_PAGE_BYTES;
    uint32_t totalGroups = 0;

    float aabbMin[4] = {0, 0, 0, 0};
    float aabbMax[4] = {0, 0, 0, 0};

    uint64_t clusterMetaOffset = 0;
    uint64_t pageTableOffset = 0;
    uint64_t groupDirOffset = 0;
    uint64_t groupDepsOffset = 0;

    uint64_t pageDataOffset = 0;
    uint32_t totalGroupDeps = 0;
    uint32_t rootGroupId = 0;
};
static_assert(sizeof(FileHeader) == 128, "FileHeader must be 128 bytes");

// 80 bytes per cluster (5 x vec4 alignment in WGSL)
struct ClusterMeta {
    float cullSphere[4];        // xyz center, w radius
    float ownSphere[4];         // xyz center, w radius (monotonic own error sphere)
    float parentSphere[4];      // xyz center, w radius (monotonic parent error sphere)
    float ownError;             // -1.0 for leaf LOD 0
    float parentError;          // +1e30 for root clusters
    uint32_t normalConePacked;  // snorm8 x,y,z + snorm8 cutoff (byte 3)
    uint32_t pageAndChildPage;  // low 16: pageId, high 16: childPageId (0xFFFF = invalid)
    uint32_t childGroupId;      // group that generated this cluster (INVALID_GROUP for LOD 0)
    uint32_t clusterDataOff;    // u32 word offset inside owning page payload
    uint32_t vertCountTriCnt;   // low 16: vertCount (<=256), high 16: triCount (<=128)
    uint32_t lodAndGroup;       // low 8: lodLevel, high 24: owning groupId
};
static_assert(sizeof(ClusterMeta) == 80, "ClusterMeta must be 80 bytes");

// 32 bytes per page (.vgm v3: stores both on-disk VMZ3 wire byteSize AND decoded GPU pagePool byteSize!)
struct PageDirEntry {
    uint64_t byteOffset;      // byte offset of VMZ3 pre-encoded page blob in file
    uint32_t byteSize;        // on-disk VMZ3 wire blob size in bytes
    uint32_t decodedByteSize; // exact GPU pagePoolBuffer decoded size in bytes (<= maxPageBytes, 4B aligned)
    uint32_t clusterStart;
    uint32_t clusterCount;
    uint32_t groupCount;
    uint32_t lodLevel;
};
static_assert(sizeof(PageDirEntry) == 32, "PageDirEntry must be 32 bytes");

// 16 bytes per cluster group (per-group watertight parent DAG!)
struct GroupDirEntry {
    uint32_t pageId;            // streaming page containing this group's child clusters
    uint32_t parentGroupOffset; // offset in GroupParentGroups[]
    uint32_t parentGroupCount;  // typically 1-2 parent groups (0 for root group)
    uint32_t lodLevel;          // LOD level of clusters in this group
};
static_assert(sizeof(GroupDirEntry) == 16, "GroupDirEntry must be 16 bytes");

#pragma pack(pop)

// Global 16-bit fixed-point quantization lattice (65,535 steps across AABB -> ~0.12mm on 8m mesh,
// < 0.04 px at extreme close-up, guaranteed bit-exact across ALL LOD boundaries for both
// compact 8B/vert (12-bit local deltas = 1/16 AABB span, covering >95% of DAG!) and wide 12B/vert!)
constexpr uint32_t POS_QUANT_BITS = 16u;
constexpr uint32_t POS_QUANT_MAX = (1u << POS_QUANT_BITS) - 1u; // 65,535
constexpr uint32_t LOCAL_DELTA_MAX = (1u << 12) - 1u;           // 4,095
constexpr uint32_t CLUSTER_FLAG_WIDE_VERT = 0x80000000u;
constexpr double UV_QUANT_SCALE = 2048.0; // 1/2048 linear UV lattice (0.5 texel on 2K maps, covers [-16..+16] in i16!)

inline uint32_t quantizeUvLinear(float t) {
    int32_t q = std::clamp(static_cast<int32_t>(std::floor(static_cast<double>(t) * UV_QUANT_SCALE + 0.5)), -32767, 32767);
    return static_cast<uint32_t>(q + 32768); // biased [1..65535]
}

struct QuantGrid {
    Vec3 minB;
    Vec3 extent;
    Vec3 invExtent;
    uint32_t posBits = 14u;
    uint32_t posMax = 16383u;

    void init(const Vec3& aabbMin, const Vec3& aabbMax, uint32_t bits = 14u) {
        minB = aabbMin;
        extent = {
            std::max(aabbMax.x - aabbMin.x, 1e-5f),
            std::max(aabbMax.y - aabbMin.y, 1e-5f),
            std::max(aabbMax.z - aabbMin.z, 1e-5f)
        };
        invExtent = {1.0f / extent.x, 1.0f / extent.y, 1.0f / extent.z};
        posBits = bits;
        posMax = (1u << bits) - 1u;
    }

    inline void quantize(const Vec3& p, uint32_t& gx, uint32_t& gy, uint32_t& gz) const {
        const double pMaxD = static_cast<double>(posMax);
        auto q = [pMaxD](float t) -> uint32_t {
            float c = std::clamp(t, 0.0f, 1.0f);
            return static_cast<uint32_t>(std::lround(c * pMaxD));
        };
        gx = q((p.x - minB.x) * invExtent.x);
        gy = q((p.y - minB.y) * invExtent.y);
        gz = q((p.z - minB.z) * invExtent.z);
    }

    inline Vec3 dequantize(uint32_t gx, uint32_t gy, uint32_t gz) const {
        const float invMax = 1.0f / static_cast<float>(posMax);
        return {
            minB.x + (static_cast<float>(gx) * invMax) * extent.x,
            minB.y + (static_cast<float>(gy) * invMax) * extent.y,
            minB.z + (static_cast<float>(gz) * invMax) * extent.z
        };
    }

    inline Vec3 snap(const Vec3& p) const {
        uint32_t gx, gy, gz;
        quantize(p, gx, gy, gz);
        return dequantize(gx, gy, gz);
    }
};

// Wide format (coarse clusters spanning > 4095 grid steps): 3 x u32 = 12 bytes/vert on exact 18-bit lattice
inline void packPos18Wide(uint32_t gx, uint32_t gy, uint32_t gz, uint32_t& w0, uint32_t& w1) {
    gx &= POS_QUANT_MAX;
    gy &= POS_QUANT_MAX;
    gz &= POS_QUANT_MAX;
    w0 = gx | ((gy & 0x3FFFu) << 18);
    w1 = (gy >> 14) | (gz << 4);
}

// Compact format (~99% of clusters!): 2 x u32 = 8 bytes/vert on exact 18-bit lattice!
// w0 = dx[0..11] | (dy[0..11] << 12) | (dz[0..7] << 24)
// w1 = dz[8..11] | (octX_10[0..9] << 4) | (octY_10[0..9] << 14) | (cavity_8[0..7] << 24)
inline void packVertCompact8(
    uint32_t dx, uint32_t dy, uint32_t dz,
    const Vec3& nIn, float attr01,
    uint32_t& w0, uint32_t& w1
) {
    Vec3 n = normalize(nIn);
    float l1 = std::abs(n.x) + std::abs(n.y) + std::abs(n.z);
    float ox = (l1 > 1e-12f) ? (n.x / l1) : 0.0f;
    float oy = (l1 > 1e-12f) ? (n.y / l1) : 0.0f;
    if (n.z < 0.0f) {
        float tmpX = (1.0f - std::abs(oy)) * (ox >= 0.0f ? 1.0f : -1.0f);
        float tmpY = (1.0f - std::abs(ox)) * (oy >= 0.0f ? 1.0f : -1.0f);
        ox = tmpX;
        oy = tmpY;
    }
    int32_t ix = std::clamp(static_cast<int32_t>(std::lround(ox * 511.0f)), -511, 511);
    int32_t iy = std::clamp(static_cast<int32_t>(std::lround(oy * 511.0f)), -511, 511);
    uint32_t ux = static_cast<uint32_t>(ix + 512) & 0x3FFu;
    uint32_t uy = static_cast<uint32_t>(iy + 512) & 0x3FFu;
    uint32_t ua = static_cast<uint32_t>(std::clamp(std::lround(attr01 * 255.0f), 0l, 255l)) & 0xFFu;

    dx &= LOCAL_DELTA_MAX;
    dy &= LOCAL_DELTA_MAX;
    dz &= LOCAL_DELTA_MAX;
    w0 = dx | (dy << 12) | ((dz & 0xFFu) << 24);
    w1 = (dz >> 8) | (ux << 4) | (uy << 14) | (ua << 24);
}

// Wide cluster origin header (2 words = 8 bytes): packs (originGx, originGy, originGz) on 18-bit lattice
inline void packClusterOrigin18(uint32_t ox, uint32_t oy, uint32_t oz, uint32_t& h0, uint32_t& h1) {
    packPos18Wide(ox, oy, oz, h0, h1);
}

// Pack unit normal (12-bit octahedral x, 12-bit octahedral y) + 8-bit unorm attr (cavity/AO)
inline uint32_t packNormalOct12AndAttr8(const Vec3& nIn, float attr01) {
    Vec3 n = normalize(nIn);
    float l1 = std::abs(n.x) + std::abs(n.y) + std::abs(n.z);
    float ox = (l1 > 1e-12f) ? (n.x / l1) : 0.0f;
    float oy = (l1 > 1e-12f) ? (n.y / l1) : 0.0f;
    if (n.z < 0.0f) {
        float tmpX = (1.0f - std::abs(oy)) * (ox >= 0.0f ? 1.0f : -1.0f);
        float tmpY = (1.0f - std::abs(ox)) * (oy >= 0.0f ? 1.0f : -1.0f);
        ox = tmpX;
        oy = tmpY;
    }
    int32_t ix = std::clamp(static_cast<int32_t>(std::lround(ox * 2047.0f)), -2047, 2047);
    int32_t iy = std::clamp(static_cast<int32_t>(std::lround(oy * 2047.0f)), -2047, 2047);
    uint32_t ux = static_cast<uint32_t>(ix + 2048) & 0xFFFu; // biased 12-bit [1..4095], center 2048
    uint32_t uy = static_cast<uint32_t>(iy + 2048) & 0xFFFu;
    uint32_t ua = static_cast<uint32_t>(std::clamp(std::lround(attr01 * 255.0f), 0l, 255l)) & 0xFFu;
    return ux | (uy << 12) | (ua << 24);
}

// Pack normal cone (axis XYZ as snorm8, cutoff as snorm8 where 127 disables culling)
inline uint32_t packNormalCone(const Vec3& axis, float cutoff, bool valid) {
    auto s8 = [](float v) -> uint32_t {
        int32_t q = std::clamp(static_cast<int32_t>(std::lround(v * 127.0f)), -127, 127);
        return static_cast<uint32_t>(q & 0xFF);
    };
    if (!valid || cutoff >= 0.97f) {
        // Cutoff = 127 (decoded 1.0 -> shader checks cutoff >= 0.99 to skip culling)
        return s8(0.0f) | (s8(1.0f) << 8) | (s8(0.0f) << 16) | (127u << 24);
    }
    Vec3 a = normalize(axis);
    // Exact angular quantization guard: inflate half-angle by +0.015 rad (> 2x max snorm8 axis error 0.0068 rad)
    // plus +0.006 snorm8 cutoff rounding guard -> 100% conservative for exact spherical cone-vs-sphere test!
    float cosT = std::sqrt(std::max(0.0f, 1.0f - cutoff * cutoff));
    constexpr float kCosEps = 0.9998875f; // cos(0.015 rad)
    constexpr float kSinEps = 0.0149994f; // sin(0.015 rad)
    float safeCutoff = cutoff * kCosEps + cosT * kSinEps + 0.006f;
    if (safeCutoff >= 0.985f) {
        return s8(0.0f) | (s8(1.0f) << 8) | (s8(0.0f) << 16) | (127u << 24);
    }
    return s8(a.x) | (s8(a.y) << 8) | (s8(a.z) << 16) | (s8(safeCutoff) << 24);
}

inline uint32_t ceilLog2U32(uint32_t n) {
    if (n <= 1u) return 0u;
    uint32_t bits = 0u;
    uint32_t v = n - 1u;
    while (v > 0u) {
        v >>= 1u;
        bits++;
    }
    return bits;
}

// Bit-exact double-precision octahedral quantization matching JS Math.floor(v + 0.5) identically!
inline void packOctDeterministic(double x, double y, double z, int32_t scale, int32_t bias, uint32_t mask, uint32_t& outX, uint32_t& outY) {
    double len = std::sqrt(x * x + y * y + z * z);
    if (len > 1e-12) {
        x /= len;
        y /= len;
        z /= len;
    } else {
        x = 0.0;
        y = 1.0;
        z = 0.0;
    }
    double l1 = std::abs(x) + std::abs(y) + std::abs(z);
    double ox = (l1 > 1e-12) ? (x / l1) : 0.0;
    double oy = (l1 > 1e-12) ? (y / l1) : 0.0;
    if (z < 0.0) {
        double tx = (1.0 - std::abs(oy)) * (ox >= 0.0 ? 1.0 : -1.0);
        double ty = (1.0 - std::abs(ox)) * (oy >= 0.0 ? 1.0 : -1.0);
        ox = tx;
        oy = ty;
    }
    int32_t ix = std::clamp(static_cast<int32_t>(std::floor(ox * static_cast<double>(scale) + 0.5)), -scale, scale);
    int32_t iy = std::clamp(static_cast<int32_t>(std::floor(oy * static_cast<double>(scale) + 0.5)), -scale, scale);
    outX = static_cast<uint32_t>(ix + bias) & mask;
    outY = static_cast<uint32_t>(iy + bias) & mask;
}

// 30-bit 3D Morton code (10 bits per axis) for spatial sorting
inline uint32_t expandBits10(uint32_t v) {
    v &= 0x3FFu;
    v = (v | (v << 16)) & 0x030000FFu;
    v = (v | (v << 8)) & 0x0300F00Fu;
    v = (v | (v << 4)) & 0x030C30C3u;
    v = (v | (v << 2)) & 0x09249249u;
    return v;
}

inline uint32_t morton3D(const Vec3& p, const Vec3& minB, const Vec3& invExt) {
    auto q = [](float t) -> uint32_t {
        float c = std::clamp(t, 0.0f, 1.0f);
        return static_cast<uint32_t>(c * 1023.0f);
    };
    uint32_t x = q((p.x - minB.x) * invExt.x);
    uint32_t y = q((p.y - minB.y) * invExt.y);
    uint32_t z = q((p.z - minB.z) * invExt.z);
    return expandBits10(x) | (expandBits10(y) << 1) | (expandBits10(z) << 2);
}

} // namespace vgm
