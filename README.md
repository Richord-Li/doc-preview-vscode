# Doc Preview (Harness Style)

一款仿 DeepSeek Harness 风格的 VS Code / Antigravity 文档预览扩展，解决在 IDE 侧边栏/编辑器中点击 `.docx`、`.xlsx`、`.pptx`、`.pdf` 等二进制文档时提示“无法在文本编辑器中显示”的问题。

## 核心功能

- **自动接管常见文档格式**：支持 `.docx`、`.doc`、`.xlsx`、`.xls`、`.pptx`、`.ppt`、`.pdf`、`.odt`、`.ods`、`.odp`、`.rtf`。
- **高保真逐页预览与缓存**：基于 LibreOffice Kit 将文档渲染为高清逐页视图，保留原始页面比例，支持缩放（`−` / `%` / `+`）、当前页码追踪、回到顶部与 SHA-1 缓存秒开。
- **顶部文件路径栏**：展示完整文件路径，点击即可一键复制。
- **“打开方式”下拉菜单**：
  - 主按钮一键使用系统默认应用打开；
  - 下拉菜单自动识别 Windows 注册表中的关联应用与本机常见软件（如 Word、Excel、PowerPoint、WPS、Edge、Chrome、VS Code 等），标注 `(默认)`；
  - 内置 **“选择其他应用...”** 系统对话框与 **“显示文件位置”**（直接在资源管理器中定位并高亮选中文件）。
- **自适应明暗主题**：自动跟随 VS Code 浅色/深色主题。

## 快速打包与安装

无需 `npm install` 或 `vsce`，仅需 Python 3 即可打包为 `.vsix`：

```bash
python pack_vsix.py
code --install-extension doc-preview-harness-0.1.2.vsix --force
```

安装完成后，在 VS Code 中按 `Ctrl + Shift + P` 执行 **`Developer: Reload Window`** 即可生效。

## 扩展配置项

在 VS Code 设置中搜索 `docPreviewHarness` 可自定义以下选项：

| 配置项 | 说明 |
| :--- | :--- |
| `docPreviewHarness.cacheDir` | 渲染页面缓存目录（留空则默认使用系统临时目录） |
| `docPreviewHarness.nodePath` | LibreOffice Kit 配套 `node.exe` 路径（留空则自动探测） |
| `docPreviewHarness.libreOfficeCliPath` | LibreOffice Kit `cli.js` 路径（留空则自动探测） |

## License

MIT
