# Ps Bridge

[English](README.en.md) · [安装与实测](docs/installation.md) · [转换原理](docs/architecture.md) · [贡献指南](CONTRIBUTING.md) · [MIT](LICENSE)

在即时设计与 Adobe Photoshop 之间双向复制图层。比如，先把一张海报送进 Photoshop 调整图片，再把整张画板贴回即时设计。只需要其中一个图层时，也可以单独复制，保留原画板。

![Ps Bridge 封面](cover.png)

## 开始使用

1. 在即时设计的插件入口加载发行包中的 jsDesign ZIP。使用本地开发入口时，先解压并选择 `manifest.json`。
2. 在即时设计面板点击「下载 PS 插件」，双击保存的 CCX，通过 Creative Cloud 安装。双端包也附有同一个 CCX。
3. 在 Photoshop 26.0 或更高版本打开 RGB、8 位文档，从「插件」菜单打开 Ps Bridge。
4. 在来源端选择图层，点击面板中的复制按钮，然后在目标端的面板粘贴。若浏览器要求手动粘贴，请在面板输入框中使用系统粘贴快捷键。

## 哪些内容可以继续编辑？

| 内容 | 转换行为 |
| --- | --- |
| 文字 | 尽量保留原生文字与分段样式。遇到缺失字体时由用户选择替代字体。 |
| 图形、图片和编组 | 尽量保留路径、层级、位置和透明度。部分效果需要核对渲染结果。 |
| 智能对象、蒙版和调整图层 | 开启「复杂图层自动转图」后，根据效果影响的范围输出图像。Photoshop 在临时副本中执行合成，支持未保存的文档。 |
| 整张画板 | 启用「原地更新原画板」后，同源匹配唯一、整板回传且导入完整时才原地更新。部分复制、缺项或来源不明确时，另行粘贴并保留旧板。 |

在目标端查看回执，了解哪些图层转为图片、哪些被跳过。换字体、跨应用渐变和混合效果可能改变外观。完整性判断依据图层转换记录，像素级外观仍需目视核对。

## 数据与隐私

两端使用系统剪贴板传递图层。剪贴板里包含设计文字、名称、图片以及用于回传的来源标识。请勿把原始剪贴板内容贴进公开 Issue。

面板在本机记住选项和确认过的字体替换。诊断工具可按需复制阶段耗时、数量、错误类别和布局测量值。布局报告用本次报告内的编号表示层级，字体报告只列数量和匹配情况。分享前请检查报告是否适合公开。

## 从源码构建

建议使用 Node.js 24 和 npm。在源码根目录运行以下命令。

```sh
npm ci
npm run check
npm run package
```

- `npm run check` 运行类型检查、自动化测试和构建。两个开发版入口位于 `dist/jsdesign/` 与 `dist/photoshop/`。
- `npm run package` 在 `release/` 输出即时设计五文件 ZIP、Photoshop CCX 和 SHA-256 清单。默认把本次生成的 CCX 嵌入即时设计面板。
- `npm run preview` 在构建后启动本地界面预览。双端传输需要在宿主中运行。
- `npm run benchmark` 使用合成数据测量剪贴板编解码性能。

项目的 `.npmrc` 关闭依赖安装脚本，离线打包只调用 Adobe UXP DevTools Core 的打包模块。按需配置 `PS_BRIDGE_DOWNLOAD_URL` 可添加公开 HTTPS 备用地址。详细选项见[安装与实测](docs/installation.md)。

## 阅读源码

建议从[一张画板如何往返](docs/architecture.md)开始。想改进文字位置，可以先看 [文字计算](src/shared/text.ts) 和 [往返测试](tests/roundtrip.test.ts)。想扩展效果支持，可以从 [Photoshop 转图规划](src/photoshop/raster-plan.ts) 和 [作用范围测试](tests/photoshop-effect-scope.test.ts) 入手。

本项目以 [MIT](LICENSE) 许可发布。运行时依赖的版权与许可见[第三方声明](THIRD_PARTY_NOTICES.md)。
