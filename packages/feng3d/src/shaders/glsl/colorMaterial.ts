/**
 * ColorMaterial 的 GLSL ES 3.00 着色器（WebGL2 / @feng3d/webgl）。
 * 与 TSL 生成的 WGSL 语义一致：顶点点变换 + 顶点色 varying，
 * 片元逐分量 = 顶点色 * 材质漫反射颜色，alpha 取顶点色。
 * 使用 Uniform Block（GLSL 名称与 WebGPU uniform 结构一致），
 * 由 @feng3d/webgl 的 runUniforms 自动按 bindingResources 路径绑定。
 */
export const colorVertexGLSL = `#version 300 es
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

export const colorFragmentGLSL = `#version 300 es
precision highp float;
uniform Material_uniforms { vec4 u_diffuseInput; } material_uniforms;
in vec4 v_color;
out vec4 fragColor;
void main()
{
    fragColor = vec4(
        v_color.r * material_uniforms.u_diffuseInput.r,
        v_color.g * material_uniforms.u_diffuseInput.g,
        v_color.b * material_uniforms.u_diffuseInput.b,
        v_color.a
    );
}
`;
