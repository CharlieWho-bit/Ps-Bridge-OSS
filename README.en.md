# Ps Bridge

[简体中文](README.md) · [MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

Copy layers between jsDesign and Adobe Photoshop through the system clipboard. Send a board to Photoshop for image editing, bring the complete board back in place, or paste selected layers separately. The plugin interface is in Simplified Chinese.

## Try it

1. Import the jsDesign ZIP through your plugin manager. For local development, extract the ZIP and select `manifest.json`.
2. Click **下载 PS 插件** in the panel to save the bundled CCX. Double-click it and follow the Creative Cloud installer. The same installer is included separately in the two-plugin archive.
3. Open an 8-bit RGB document in Photoshop 26.0 or later and open Ps Bridge from the Plugins menu.
4. Copy a selection using the source panel and paste through the destination panel. Choose replacement fonts when prompted.

Text, paths, images and groups stay editable where supported. For complex effects, Photoshop can render the affected layers in a temporary copy. Inspect the receipt for rasterized or skipped content. In-place updates require a unique source match, a complete board selection and a complete import. Partial transfers preserve the original board. Check typography, gradients and blending visually after conversion.

## Development

Use Node.js 24 and npm. Run `npm ci`, `npm run check` and `npm run package` from the project root. Development manifests are in `dist/jsdesign` and `dist/photoshop`. Packages and checksums are in `release`. The repository disables dependency install scripts for offline UXP packaging.

Start with the [layer model](src/shared/model.ts), [clipboard codec](src/shared/protocol.ts), [rasterization planner](src/photoshop/raster-plan.ts) and [board replacement tests](tests/jsdesign-replacement.test.ts). The [architecture notes](docs/architecture.md) explain the design in Chinese.

Clipboard data contains artwork, names, text, images and source identifiers. Use synthetic examples for public bug reports. Share only the diagnostic details required to reproduce the issue.

Copyright (c) 2026 Ps Bridge Contributors. Licensed under the [MIT License](LICENSE).
