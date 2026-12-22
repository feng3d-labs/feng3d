/**
 * PointMaterial 的 GLSL ES 3.00 着色器（WebGL2 / @feng3d/webgl）。
 * 与 WGSL 语义一致：PointGeometry 把每个点扩成 4 顶点 billboard，
 * a_uv 为 corner [-1,1]；顶点按 u_PointSize / u_Viewport 在 NDC 空间展开并乘 clipPos.w 做透视修正；
 * 片元 = 顶点色 xyz * u_color.xyz，alpha 取顶点色。
 */
export const pointVertexGLSL = `#version 300 es
precision highp float;
uniform Transform { mat4 u_modelMatrix; } transform;
uniform CameraUniforms { mat4 u_viewProjection; } cameraUniforms;
uniform GlobalUniforms { vec2 u_Viewport; } globalUniforms;
uniform Material_uniforms { vec4 u_color; float u_PointSize; } material_uniforms;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec4 a_color;
layout(location = 2) in vec2 a_uv;
out vec4 v_color;
void main()
{
    vec4 worldPosition = transform.u_modelMatrix * vec4(a_position, 1.0);
    vec4 clipPos = cameraUniforms.u_viewProjection * worldPosition;
    vec2 ndcOffset = a_uv * material_uniforms.u_PointSize / globalUniforms.u_Viewport * 2.0;
    gl_Position = vec4(clipPos.xy + ndcOffset * clipPos.w, clipPos.z, clipPos.w);
    v_color = a_color;
}
`;

export const pointFragmentGLSL = `#version 300 es
precision highp float;
uniform Material_uniforms { vec4 u_color; float u_PointSize; } material_uniforms;
in vec4 v_color;
out vec4 fragColor;
void main()
{
    fragColor = vec4(v_color.xyz * material_uniforms.u_color.xyz, v_color.a);
}
`;
