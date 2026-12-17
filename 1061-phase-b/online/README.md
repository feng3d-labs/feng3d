# #1061 Phase B 线上预览验收（PR #1093，feng3d-previews）

- 预览入口：https://feng3d-labs.github.io/feng3d-previews/preview/pr-1093/engine/（meta sha 实测 a52168c079096bee49dfe803748a0be358493fe3；PR preview run 49995949058 构建 head 2057f793e 并推送，diff a52168c..2057f793e 仅 editor schema + docs，示例/运行时代码一致）
- 环境：headless Chrome 159 / RTX 3070 / 1440×840；3 个页面 0 console error / 0 page error / 0 WGSL/WebGPU validation error / 0 failed request

| 页面 | readyMs | 数据 | 0 error |
|---|---|---|---|
| online-demo-pbr-shadow-tricull | 2790 | sourceTri=196608 pbrTextures=4 shadow=true triCull=88727→49371 triVerify=true frames=2 | 0 error |
| online-demo-default | 459 | sourceTri=196608 pbrTextures=0 shadow=false triCull=off triVerify=n/a frames=2 | 0 error |
| online-world | 784 | runtimes=3 shadows=true fallback=false frames=1 | 0 error |

- 线上默认资产 `citadel_128.vgm`（2,470,327 B / 196,608 源三角形，preview manifest 自动选择，Range 206 支持）；10M+ `citadel_1024.vgc` 不入库、线上不部署（仅本地 `--big` 验收，见上级目录 report.json）。
- 合并后主站地址（合并后生效，未作为本 PR 已验证链接）：https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshDemo.html 与 .../VirtualMeshWorldDemo.html；PR 预览地址：https://feng3d-labs.github.io/feng3d-previews/preview/pr-1093/engine/src/renderer/VirtualMeshDemo.html
