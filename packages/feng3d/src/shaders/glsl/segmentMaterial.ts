/**
 * SegmentMaterial 的 GLSL ES 3.00 着色器（WebGL2 / @feng3d/webgl）。
 * 与 WGSL 语义一致：顶点点变换 + 顶点色 varying；
 * 片元逐分量 = 顶点色 * u_segmentColor，alpha 取顶点色。
 */
export const segmentVertexGLSL = `#version 300 es
precision highp float;
uniform Transform { mat4 u_modelMatrix; } transform;
uniform CameraUniforms { mat4 u_viewProjection; } cameraUniforms;
layout(location = 0) in vec3 a_position;
layout(location = 1) in vec4 a_color;
out vec4 v_color;
void main()
{
    vec4 worldPosition = transform.u_modelMatrix * vec4(a_position, 1.0);
    gl_Position = cameraUniforms.u_viewProjection * worldPosition;
    v_color = a_color;
}
`;

export const segmentFragmentGLSL = `#version 300 es
precision highp float;
uniform Material_uniforms { vec4 u_segmentColor; } material_uniforms;
in vec4 v_color;
out vec4 fragColor;
void main()
{
    fragColor = vec4(
        v_color.r * material_uniforms.u_segmentColor.r,
        v_color.g * material_uniforms.u_segmentColor.g,
        v_color.b * material_uniforms.u_segmentColor.b,
        v_color.a
    );
}
`;
