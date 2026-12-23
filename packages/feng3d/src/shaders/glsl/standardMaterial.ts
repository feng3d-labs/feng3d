/**
 * StandardMaterial 的 GLSL ES 3.00 着色器（WebGL2 / @feng3d/webgl）。
 * 覆盖基础光照：环境光、方向光（漫反射 + 高光）、自发光、雾、alpha 测试、法线/漫反射/高光贴图。
 * 不支持的增强项（WebGPU 仍完整支持）：阴影贴图采样（WebGL 端 shadow=1）、点光源/聚光灯数组、
 * 环境立方体贴图（默认 1x1x6 白纹理无影响）、PBR 金属粗糙度着色。
 * Uniform Block 名称/成员与 WGSL 结构保持一致，由 @feng3d/webgl runUniforms 自动绑定。
 */
export function getStandardVertexGLSL(): string
{
    return `#version 300 es
precision highp float;
uniform Transform { mat4 u_modelMatrix; mat4 u_ITModelMatrix; } transform;
uniform CameraUniforms { mat4 u_viewProjection; mat4 u_viewMatrix; vec3 u_cameraPos; } cameraUniforms;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec3 a_tangent;
layout(location = 3) in vec2 a_uv;
layout(location = 4) in vec4 a_color;
out vec3 v_worldPosition;
out vec3 v_worldNormal;
out vec3 v_worldTangent;
out vec3 v_worldBitangent;
out vec2 v_uv;
out vec4 v_color;
void main()
{
    vec4 position = vec4(a_position, 1.0);
    vec4 worldPosition = transform.u_modelMatrix * position;
    v_worldPosition = worldPosition.xyz;
    gl_Position = cameraUniforms.u_viewProjection * worldPosition;
    vec3 normal = normalize((transform.u_ITModelMatrix * vec4(a_normal, 0.0)).xyz);
    vec3 tangent = normalize((transform.u_modelMatrix * vec4(a_tangent, 0.0)).xyz);
    vec3 bitangent = cross(normal, tangent);
    v_worldNormal = normal;
    v_worldTangent = tangent;
    v_worldBitangent = bitangent;
    v_uv = a_uv;
    v_color = a_color;
}
`;
}

export function getStandardFragmentGLSL(_linearLighting = false, _pbr = false): string
{
    return `#version 300 es
precision highp float;
struct DirectionalLightData
{
    vec3 direction;
    float intensity;
    vec3 color;
};
uniform CameraUniforms { mat4 u_viewProjection; mat4 u_viewMatrix; vec3 u_cameraPos; } cameraUniforms;
uniform GlobalUniforms { vec4 u_sceneAmbientColor; } globalUniforms;
uniform Lights { DirectionalLightData u_directionalLight; } lights;
uniform Material_uniforms
{
    vec4 u_diffuse;
    float u_alphaThreshold;
    vec4 u_specular;
    float u_glossiness;
    float u_normalScale;
    vec4 u_ambient;
    vec4 u_emissive;
    float u_fogMinDistance;
    float u_fogMaxDistance;
    vec4 u_fogColor;
    float u_fogDensity;
    float u_fogMode;
} material_uniforms;
uniform sampler2D s_normal;
uniform sampler2D s_diffuse;
uniform sampler2D s_specular;
in vec3 v_worldPosition;
in vec3 v_worldNormal;
in vec3 v_worldTangent;
in vec3 v_worldBitangent;
in vec2 v_uv;
in vec4 v_color;
out vec4 fragColor;
void main()
{
    vec4 finalColor = vec4(1.0);
    finalColor = v_color * finalColor;
    vec3 sampledNormal = texture(s_normal, v_uv).xyz * 2.0 - 1.0;
    vec3 scaledNormal = vec3(sampledNormal.x * material_uniforms.u_normalScale, sampledNormal.y * material_uniforms.u_normalScale, sampledNormal.z);
    vec3 normal = vec3(0.0, 0.0, 1.0);
    float normalLen = length(v_worldNormal);
    if (normalLen > 0.00001)
    {
        vec3 worldNormal = v_worldNormal / normalLen;
        float tangentLen = length(v_worldTangent);
        if (tangentLen > 0.00001)
        {
            vec3 tangent = v_worldTangent / tangentLen;
            float bitangentLen = length(v_worldBitangent);
            vec3 bitangent = bitangentLen > 0.00001 ? v_worldBitangent / bitangentLen : cross(worldNormal, tangent);
            normal = normalize(tangent * scaledNormal.x + bitangent * scaledNormal.y + worldNormal * scaledNormal.z);
        }
        else
        {
            normal = worldNormal;
        }
    }
    vec4 diffuseColor = material_uniforms.u_diffuse;
    vec4 sampledDiffuse = texture(s_diffuse, v_uv);
    diffuseColor = finalColor * diffuseColor * sampledDiffuse;
    if (diffuseColor.a < material_uniforms.u_alphaThreshold)
    {
        discard;
    }
    finalColor = diffuseColor;
    vec3 ambientColor = material_uniforms.u_ambient.a * material_uniforms.u_ambient.rgb * globalUniforms.u_sceneAmbientColor.rgb * globalUniforms.u_sceneAmbientColor.a;
    vec3 viewDir = normalize(cameraUniforms.u_cameraPos - v_worldPosition);
    vec4 specularMap = texture(s_specular, v_uv);
    vec3 specularColor = specularMap.xyz;
    float glossiness = material_uniforms.u_glossiness * specularMap.a;
    vec3 resultColor = vec3(0.0);
    bool hasDirectional = lights.u_directionalLight.intensity > 0.0;
    if (hasDirectional)
    {
        vec3 lightDir = normalize(lights.u_directionalLight.direction * -1.0);
        float diffuse = clamp(dot(normal, lightDir), 0.0, 1.0);
        vec3 halfVec = normalize(lightDir + viewDir);
        float specular = glossiness <= 0.0 ? 0.0 : pow(max(dot(normal, halfVec), 0.0), glossiness);
        resultColor = resultColor + (((diffuse * diffuseColor.xyz * 0.3183098861837907 + specular * specularColor * diffuse) * lights.u_directionalLight.color) * lights.u_directionalLight.intensity);
    }
    resultColor = resultColor + ambientColor * diffuseColor.xyz * 0.3183098861837907;
    vec3 emissive = material_uniforms.u_emissive.xyz;
    resultColor = pow(pow(resultColor, vec3(2.2)) + emissive, vec3(0.45454545454545453));
    if (hasDirectional)
    {
        finalColor = vec4(resultColor, diffuseColor.a);
    }
    if (material_uniforms.u_fogMode > 0.0)
    {
        vec4 viewPosition = cameraUniforms.u_viewMatrix * vec4(v_worldPosition, 1.0);
        float dist = viewPosition.z * -1.0;
        float fogFactor;
        if (material_uniforms.u_fogMode == 1.0)
        {
            fogFactor = 1.0 - exp(material_uniforms.u_fogDensity * dist * -1.0);
        }
        else if (material_uniforms.u_fogMode == 2.0)
        {
            fogFactor = 1.0 - exp(material_uniforms.u_fogDensity * material_uniforms.u_fogDensity * dist * dist * -1.0);
        }
        else
        {
            float range = max(material_uniforms.u_fogMaxDistance - material_uniforms.u_fogMinDistance, 0.0001);
            float fogT = clamp((dist - material_uniforms.u_fogMinDistance) / range, 0.0, 1.0);
            fogFactor = fogT * fogT * (3.0 - fogT * 2.0);
        }
        finalColor = vec4(mix(finalColor.xyz, material_uniforms.u_fogColor.xyz, fogFactor), finalColor.a);
    }
    fragColor = finalColor;
}
`;
}
