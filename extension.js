const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

/**
 * 解析渲染缓存目录及 LibreOffice Kit 引擎路径（优先读取设置，留空则自动探测）
 */
function resolveRuntimePaths() {
  const config = vscode.workspace.getConfiguration('docPreviewHarness');
  const home = os.homedir();

  const cacheRoot = (config.get('cacheDir') || '').trim() || path.join(os.tmpdir(), 'doc-preview-cache');

  let nodeExe = (config.get('nodePath') || '').trim();
  if (!nodeExe) {
    const nodeCandidates = [
      path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
      'node'
    ];
    nodeExe = nodeCandidates.find((p) => p === 'node' || fs.existsSync(p)) || 'node';
  }

  let cliJs = (config.get('libreOfficeCliPath') || '').trim();
  if (!cliJs) {
    const cliCandidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek', 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js'),
      path.join(process.env.ProgramFiles || '', 'DeepSeek', 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js')
    ];
    cliJs = cliCandidates.find((p) => p && fs.existsSync(p)) || '';
  }

  return { cacheRoot, nodeExe, cliJs };
}

/**
 * 通过 PowerShell 探测当前文件扩展名对应的本机可打开应用列表（包含默认应用标记与常见应用）
 */
function discoverOpenWithApps(filePath) {
  return new Promise((resolve) => {
    const ext = path.extname(filePath).toLowerCase();
    const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$ext = '${ext.replace(/'/g, "''")}'
$apps = New-Object System.Collections.ArrayList
$seen = @{}

function Add-App($name, $exe, $isDefault, $icon) {
  if (-not $exe) { return }
  $exeClean = $exe.Trim().Trim('"')
  if (-not (Test-Path -LiteralPath $exeClean)) { return }
  $key = $exeClean.ToLowerInvariant()
  if ($seen.ContainsKey($key)) {
    if ($isDefault) {
      foreach ($a in $apps) { if ($a.exe.ToLowerInvariant() -eq $key) { $a.isDefault = $true } }
    }
    return
  }
  $seen[$key] = $true
  if (-not $name) {
    $vi = (Get-Item -LiteralPath $exeClean).VersionInfo
    $name = if ($vi.FileDescription) { $vi.FileDescription } elseif ($vi.ProductName) { $vi.ProductName } else { [System.IO.Path]::GetFileNameWithoutExtension($exeClean) }
  }
  [void]$apps.Add([PSCustomObject]@{ name = $name; exe = $exeClean; isDefault = [bool]$isDefault; icon = $icon })
}

function Parse-ExeFromCmd($cmd) {
  if (-not $cmd) { return $null }
  $cmd = [Environment]::ExpandEnvironmentVariables($cmd)
  if ($cmd -match '^"([^"]+?\\.exe)"') { return $Matches[1] }
  if ($cmd -match '^([^\\s]+?\\.exe)') { return $Matches[1] }
  return $null
}

function Resolve-ProgId($progId, $isDefault) {
  if (-not $progId) { return }
  $cmd = (Get-ItemProperty -Path "Registry::HKEY_CLASSES_ROOT\\$progId\\shell\\open\\command").'(default)'
  if (-not $cmd) { $cmd = (Get-ItemProperty -Path "Registry::HKEY_CURRENT_USER\\Software\\Classes\\$progId\\shell\\open\\command").'(default)' }
  $exe = Parse-ExeFromCmd $cmd
  if ($exe) {
    $friendly = (Get-ItemProperty -Path "Registry::HKEY_CLASSES_ROOT\\$progId").FriendlyTypeName
    $name = $null
    if ($exe -match 'WINWORD\\.EXE$') { $name = 'Word' }
    elseif ($exe -match 'EXCEL\\.EXE$') { $name = 'Excel' }
    elseif ($exe -match 'POWERPNT\\.EXE$') { $name = 'PowerPoint' }
    elseif ($exe -match 'wps\\.exe$') { $name = 'WPS Office' }
    elseif ($exe -match 'msedge\\.exe$') { $name = 'Microsoft Edge' }
    elseif ($exe -match 'chrome\\.exe$') { $name = 'Google Chrome' }
    elseif ($exe -match 'quark\\.exe$') { $name = '夸克' }
    elseif ($exe -match 'Code\\.exe$') { $name = 'Visual Studio Code' }
    elseif ($exe -match 'notepad\\.exe$') { $name = '记事本' }
    Add-App $name $exe $isDefault ''
  }
}

# 1. 检测当前默认 ProgId (UserChoice)
$uc = (Get-ItemProperty -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\$ext\\UserChoice").ProgId
if ($uc) { Resolve-ProgId $uc $true }
$hkcrDef = (Get-ItemProperty -Path "Registry::HKEY_CLASSES_ROOT\\$ext").'(default)'
if ($hkcrDef) { Resolve-ProgId $hkcrDef (-not $uc) }

# 2. 检测 OpenWithProgids
$owp1 = Get-Item -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\$ext\\OpenWithProgids"
if ($owp1) { foreach ($p in $owp1.GetValueNames()) { if ($p) { Resolve-ProgId $p $false } } }
$owp2 = Get-Item -Path "Registry::HKEY_CLASSES_ROOT\\$ext\\OpenWithProgids"
if ($owp2) { foreach ($p in $owp2.GetValueNames()) { if ($p) { Resolve-ProgId $p $false } } }

# 3. 常见本机应用候选探测（保证 Word / WPS / Edge / Chrome / 夸克 / VS Code 等随时可选）
$candidates = @(
  @{ name='Word'; paths=@("$env:ProgramFiles\\Microsoft Office\\root\\Office16\\WINWORD.EXE", "\${env:ProgramFiles(x86)}\\Microsoft Office\\root\\Office16\\WINWORD.EXE", "C:\\Program Files\\Microsoft Office\\Office16\\WINWORD.EXE") },
  @{ name='Excel'; paths=@("$env:ProgramFiles\\Microsoft Office\\root\\Office16\\EXCEL.EXE", "\${env:ProgramFiles(x86)}\\Microsoft Office\\root\\Office16\\EXCEL.EXE") },
  @{ name='PowerPoint'; paths=@("$env:ProgramFiles\\Microsoft Office\\root\\Office16\\POWERPNT.EXE", "\${env:ProgramFiles(x86)}\\Microsoft Office\\root\\Office16\\POWERPNT.EXE") },
  @{ name='WPS Office'; paths=@("$env:LOCALAPPDATA\\Kingsoft\\WPS Office\\ksolaunch.exe", "C:\\Program Files (x86)\\Kingsoft\\WPS Office\\ksolaunch.exe") },
  @{ name='Microsoft Edge'; paths=@("\${env:ProgramFiles(x86)}\\Microsoft\\Edge\\Application\\msedge.exe", "$env:ProgramFiles\\Microsoft\\Edge\\Application\\msedge.exe") },
  @{ name='Google Chrome'; paths=@("$env:ProgramFiles\\Google\\Chrome\\Application\\chrome.exe", "\${env:ProgramFiles(x86)}\\Google\\Chrome\\Application\\chrome.exe", "$env:LOCALAPPDATA\\Google\\Chrome\\Application\\chrome.exe") },
  @{ name='Visual Studio Code'; paths=@("$env:LOCALAPPDATA\\Programs\\Microsoft VS Code\\Code.exe", "$env:ProgramFiles\\Microsoft VS Code\\Code.exe") },
  @{ name='记事本'; paths=@("$env:WINDIR\\System32\\notepad.exe") }
)
foreach ($cand in $candidates) {
  foreach ($p in $cand.paths) {
    if ($p -and (Test-Path -LiteralPath $p)) {
      Add-App $cand.name $p $false ''
      break
    }
  }
}

$apps | ConvertTo-Json -Compress
`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true
    }, (err, stdout) => {
      if (err || !stdout || !stdout.trim()) {
        return resolve([]);
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        const list = Array.isArray(parsed) ? parsed : [parsed];
        resolve(list.filter(x => x && x.exe));
      } catch {
        resolve([]);
      }
    });
  });
}

/**
 * 调用本机 LibreOffice Kit 将文档渲染为高清 PNG 页面（带 E 盘 SHA-256 缓存）
 */
function renderDocumentPages(filePath, forceRefresh = false) {
  return new Promise((resolve, reject) => {
    const { cacheRoot, nodeExe, cliJs } = resolveRuntimePaths();

    if (!fs.existsSync(filePath)) {
      return reject(new Error(`文件不存在：${filePath}`));
    }
    if (!cliJs || !fs.existsSync(cliJs)) {
      return reject(new Error(`未找到 LibreOffice Kit 渲染引擎，请在设置中配置 docPreviewHarness.libreOfficeCliPath 与 docPreviewHarness.nodePath。`));
    }

    const stat = fs.statSync(filePath);
    const keyHash = crypto.createHash('sha1').update(`${filePath}|${stat.size}|${stat.mtimeMs}`).digest('hex').slice(0, 16);
    const jobDir = path.join(cacheRoot, keyHash);
    const renderDir = path.join(jobDir, 'render');
    const manifestPath = path.join(jobDir, 'manifest.json');

    // 命中缓存直接返回
    if (!forceRefresh && fs.existsSync(manifestPath)) {
      try {
        const cached = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (cached && Array.isArray(cached.images) && cached.images.length > 0 && fs.existsSync(cached.images[0].path)) {
          return resolve({ ...cached, fromCache: true, cacheDir: renderDir });
        }
      } catch {
        // ignore broken cache
      }
    }

    // 清理旧目录（cli.js 要求 output-dir 不预先存在）
    try {
      if (fs.existsSync(jobDir)) {
        fs.rmSync(jobDir, { recursive: true, force: true });
      }
      fs.mkdirSync(jobDir, { recursive: true });
    } catch (e) {
      return reject(new Error(`创建缓存目录失败：${e.message}`));
    }

    execFile(nodeExe, [cliJs, 'render', '--input', filePath, '--output-dir', renderDir], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      timeout: 120000,
      windowsHide: true
    }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(`文档渲染失败：${stderr || err.message}`));
      }
      // 从 stdout 中解析 JSON manifest
      const lines = (stdout || '').trim().split(/\r?\n/);
      let manifest = null;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (line.startsWith('{') && line.endsWith('}')) {
          try {
            manifest = JSON.parse(line);
            break;
          } catch {
            // continue
          }
        }
      }
      if (!manifest || !Array.isArray(manifest.images) || manifest.images.length === 0) {
        return reject(new Error(`渲染引擎未返回有效页面清单。`));
      }
      try {
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
      } catch {
        // ignore write cache error
      }
      resolve({ ...manifest, fromCache: false, cacheDir: renderDir });
    });
  });
}

function openWithDefaultApp(filePath) {
  spawn('cmd.exe', ['/c', 'start', '""', filePath], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function openWithSpecificApp(exePath, filePath) {
  spawn(exePath, [filePath], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
}

function openWithSystemDialog(filePath) {
  spawn('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', filePath], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function revealInExplorer(filePath) {
  spawn('explorer.exe', [`/select,${filePath}`], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

class DocPreviewDocument {
  constructor(uri) {
    this.uri = uri;
  }
  dispose() {}
}

class DocPreviewEditorProvider {
  constructor(context) {
    this.context = context;
  }

  openCustomDocument(uri) {
    return new DocPreviewDocument(uri);
  }

  async resolveCustomEditor(document, webviewPanel) {
    const filePath = document.uri.fsPath;
    const { cacheRoot } = resolveRuntimePaths();
    fs.mkdirSync(cacheRoot, { recursive: true });

    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.file(cacheRoot),
        vscode.Uri.file(path.dirname(filePath)),
        this.context.extensionUri
      ]
    };

    webviewPanel.webview.html = this.getHtml(webviewPanel.webview, filePath);

    const doRender = async (forceRefresh = false) => {
      webviewPanel.webview.postMessage({ type: 'loading', forceRefresh });
      try {
        const result = await renderDocumentPages(filePath, forceRefresh);
        const pageUris = result.images.map((img) => ({
          page: img.page,
          width: img.width,
          height: img.height,
          src: webviewPanel.webview.asWebviewUri(vscode.Uri.file(img.path)).toString()
        }));
        webviewPanel.webview.postMessage({
          type: 'rendered',
          pageCount: result.pageCount,
          fromCache: result.fromCache,
          pages: pageUris
        });
      } catch (err) {
        webviewPanel.webview.postMessage({
          type: 'error',
          message: err.message || String(err)
        });
      }
    };

    // 并行拉取可打开应用列表与渲染文档
    discoverOpenWithApps(filePath).then((apps) => {
      webviewPanel.webview.postMessage({ type: 'apps', apps });
    });
    doRender(false);

    // 监听来自 Webview 的用户操作
    webviewPanel.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case 'refresh':
          await doRender(true);
          break;
        case 'openDefault':
          openWithDefaultApp(filePath);
          break;
        case 'openWithApp':
          if (msg.exe) openWithSpecificApp(msg.exe, filePath);
          break;
        case 'openWithDialog':
          openWithSystemDialog(filePath);
          break;
        case 'revealInExplorer':
          revealInExplorer(filePath);
          break;
        case 'copyPath':
          await vscode.env.clipboard.writeText(filePath);
          vscode.window.setStatusBarMessage(`已复制路径：${filePath}`, 2500);
          break;
      }
    });
  }

  getHtml(webview, filePath) {
    const nonce = crypto.randomBytes(16).toString('hex');
    const escapedPath = filePath
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: https:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<title>文档预览</title>
<style>
  :root {
    --bg-canvas: var(--vscode-editor-background, #f3f2ee);
    --bg-toolbar: var(--vscode-editorGroupHeader-tabsBackground, #f7f6f2);
    --bg-menu: var(--vscode-menu-background, #ffffff);
    --fg-primary: var(--vscode-foreground, #1f2328);
    --fg-muted: var(--vscode-descriptionForeground, #656d76);
    --border-color: var(--vscode-panel-border, rgba(128,128,128,0.22));
    --hover-bg: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.14));
    --accent: var(--vscode-button-background, #2b6cb0);
    --shadow-menu: 0 10px 30px rgba(0, 0, 0, 0.22), 0 2px 8px rgba(0, 0, 0, 0.12);
    --shadow-page: 0 4px 18px rgba(0, 0, 0, 0.16);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0 !important; padding: 0 !important;
    width: 100%; height: 100%;
    overflow: hidden !important;
    background: var(--bg-canvas);
    color: var(--fg-primary);
    font-family: "Microsoft YaHei", "Segoe UI", system-ui, sans-serif;
    font-size: 13px;
  }

  /* 顶部工具栏（fixed 定位，完全不依赖 flex 高度链） */
  .toolbar {
    position: fixed;
    top: 0; left: 0; right: 0;
    height: 44px;
    padding: 0 14px;
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    background: var(--bg-toolbar);
    border-bottom: 1px solid var(--border-color);
    user-select: none;
    z-index: 50;
  }
  .path-bar {
    flex: 1; min-width: 0;
    display: flex; align-items: center; gap: 8px;
  }
  .file-path {
    font-size: 12.5px;
    color: var(--fg-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    cursor: pointer;
    padding: 4px 6px;
    border-radius: 6px;
    transition: background 0.15s, color 0.15s;
  }
  .file-path:hover {
    background: var(--hover-bg);
    color: var(--fg-primary);
  }
  .toolbar-actions {
    display: flex; align-items: center; gap: 6px; flex-shrink: 0;
  }
  .icon-btn {
    height: 30px; min-width: 30px; padding: 0 8px;
    border: 1px solid transparent;
    border-radius: 7px;
    background: transparent;
    color: var(--fg-primary);
    cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    font-size: 13px;
    transition: background 0.15s, border-color 0.15s;
  }
  .icon-btn:hover { background: var(--hover-bg); }
  .icon-btn:active { transform: scale(0.97); }

  /* 组合打开方式按钮（图标 + 下拉箭头） */
  .split-btn-wrap {
    position: relative;
    display: inline-flex; align-items: center;
    border: 1px solid var(--border-color);
    border-radius: 8px;
    background: var(--bg-menu);
  }
  .split-main {
    height: 28px; padding: 0 9px;
    border: none; background: transparent; color: var(--fg-primary);
    cursor: pointer; display: inline-flex; align-items: center; gap: 5px;
    border-radius: 7px 0 0 7px;
    font-size: 12.5px;
  }
  .split-main:hover { background: var(--hover-bg); }
  .split-divider {
    width: 1px; height: 16px; background: var(--border-color);
  }
  .split-caret {
    height: 28px; width: 24px;
    border: none; background: transparent; color: var(--fg-muted);
    cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
    border-radius: 0 7px 7px 0;
  }
  .split-caret:hover { background: var(--hover-bg); color: var(--fg-primary); }

  /* 下拉菜单（复刻图2圆角悬浮卡片） */
  .dropdown-menu {
    display: none;
    position: absolute;
    top: 36px; right: 0;
    min-width: 240px; max-width: 300px;
    max-height: 440px; overflow-y: auto;
    background: var(--bg-menu);
    border: 1px solid var(--border-color);
    border-radius: 12px;
    box-shadow: var(--shadow-menu);
    padding: 6px;
    z-index: 100;
  }
  .dropdown-menu.open { display: block; }
  .menu-item {
    width: 100%;
    border: none; background: transparent; color: var(--fg-primary);
    padding: 8px 10px;
    border-radius: 8px;
    cursor: pointer;
    display: flex; align-items: center; gap: 10px;
    font-size: 13px; text-align: left;
    transition: background 0.12s;
  }
  .menu-item:hover { background: var(--hover-bg); }
  .menu-badge {
    width: 22px; height: 22px; border-radius: 6px;
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 11px; font-weight: 700; flex-shrink: 0;
    color: #fff;
  }
  .menu-label {
    flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .menu-sep {
    height: 1px; background: var(--border-color); margin: 5px 6px;
  }

  /* 文档滚动预览区（fixed 占满工具栏下方，纯 block 块级排版，彻底杜绝任何压缩） */
  .viewport {
    position: fixed;
    top: 44px; left: 0; right: 0; bottom: 0;
    overflow: auto;
    padding: 20px 24px 80px;
    display: block;
    background: var(--bg-canvas);
  }
  .page-card {
    display: block;
    margin: 0 auto 20px auto;
    background: #ffffff;
    box-shadow: var(--shadow-page);
    border-radius: 3px;
    overflow: hidden;
    position: relative;
  }
  .page-card img {
    display: block !important;
    max-width: none !important;
    max-height: none !important;
    object-fit: contain;
  }
  .page-tag {
    position: absolute;
    right: 10px; bottom: 8px;
    font-size: 11px;
    padding: 2px 7px;
    border-radius: 10px;
    background: rgba(0, 0, 0, 0.45);
    color: #fff;
    opacity: 0;
    transition: opacity 0.18s;
    pointer-events: none;
  }
  .page-card:hover .page-tag { opacity: 1; }

  /* 加载与错误态 */
  .state-box {
    margin: auto;
    text-align: center;
    max-width: 460px;
    padding: 28px;
    border-radius: 12px;
    background: var(--bg-toolbar);
    border: 1px solid var(--border-color);
  }
  .spinner {
    width: 30px; height: 30px;
    border: 3px solid var(--border-color);
    border-top-color: var(--accent);
    border-radius: 50%;
    margin: 0 auto 14px;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* 左下角缩放与页码悬浮胶囊 */
  .float-zoom {
    position: fixed;
    left: 16px; bottom: 16px;
    display: flex; align-items: center; gap: 4px;
    background: var(--bg-menu);
    border: 1px solid var(--border-color);
    border-radius: 999px;
    padding: 4px 10px;
    box-shadow: 0 4px 14px rgba(0,0,0,0.16);
    z-index: 30;
    user-select: none;
  }
  .zoom-btn {
    border: none; background: transparent; color: var(--fg-primary);
    width: 24px; height: 24px; border-radius: 50%;
    cursor: pointer; font-size: 14px; font-weight: 600;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .zoom-btn:hover { background: var(--hover-bg); }
  .zoom-text { font-size: 12px; min-width: 42px; text-align: center; color: var(--fg-muted); }
  .page-counter {
    font-size: 12px; color: var(--fg-muted);
    padding-left: 8px; margin-left: 4px;
    border-left: 1px solid var(--border-color);
  }

  /* 右下角回到顶部按钮 */
  .float-top {
    position: fixed;
    right: 18px; bottom: 18px;
    width: 36px; height: 36px;
    border-radius: 50%;
    border: 1px solid var(--border-color);
    background: var(--bg-menu);
    color: var(--fg-primary);
    box-shadow: 0 4px 14px rgba(0,0,0,0.16);
    cursor: pointer;
    display: none;
    align-items: center; justify-content: center;
    font-size: 16px;
    z-index: 30;
  }
  .float-top.show { display: inline-flex; }
  .float-top:hover { background: var(--hover-bg); }
</style>
</head>
<body>
<div class="app">
  <div class="toolbar">
    <div class="path-bar">
      <div class="file-path" id="filePathText" title="点击复制完整路径">${escapedPath}</div>
    </div>
    <div class="toolbar-actions">
      <button class="icon-btn" id="btnRefresh" title="重新渲染文档">↻</button>

      <div class="split-btn-wrap" id="openWithWrap">
        <button class="split-main" id="btnOpenDefault" title="使用默认应用打开">
          <span>↗</span><span>打开</span>
        </button>
        <div class="split-divider"></div>
        <button class="split-caret" id="btnToggleMenu" title="选择打开方式 / 显示文件位置">▾</button>

        <div class="dropdown-menu" id="openMenu">
          <div id="appListContainer">
            <div style="padding:8px 10px;color:var(--fg-muted);font-size:12px;">正在检测可用应用...</div>
          </div>
          <div class="menu-sep"></div>
          <button class="menu-item" id="btnOpenSystemDialog">
            <span class="menu-badge" style="background:#64748b;">⚙</span>
            <span class="menu-label">选择其他应用...</span>
          </button>
          <button class="menu-item" id="btnRevealMenu">
            <span class="menu-badge" style="background:#d97706;">📁</span>
            <span class="menu-label">显示文件位置</span>
          </button>
        </div>
      </div>

      <button class="icon-btn" id="btnRevealQuick" title="在资源管理器中显示文件位置">📁</button>
    </div>
  </div>

  <div class="viewport" id="viewport">
    <div class="state-box" id="loadingBox">
      <div class="spinner"></div>
      <div style="font-weight:600;margin-bottom:6px;">正在高保真渲染文档页面...</div>
      <div style="font-size:12px;color:var(--fg-muted);">首次打开需调用 LibreOffice Kit 转换，后续将秒开缓存</div>
    </div>
  </div>

  <div class="float-zoom" id="zoomBar" style="display:none;">
    <button class="zoom-btn" id="btnZoomOut" title="缩小">−</button>
    <span class="zoom-text" id="zoomVal">85%</span>
    <button class="zoom-btn" id="btnZoomIn" title="放大">+</button>
    <span class="page-counter" id="pageCounter">1 / 1</span>
  </div>

  <button class="float-top" id="btnBackTop" title="回到顶部">↑</button>
</div>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const viewport = document.getElementById('viewport');
  const openMenu = document.getElementById('openMenu');
  const appListContainer = document.getElementById('appListContainer');
  const zoomBar = document.getElementById('zoomBar');
  const zoomVal = document.getElementById('zoomVal');
  const pageCounter = document.getElementById('pageCounter');
  const btnBackTop = document.getElementById('btnBackTop');

  let zoomPercent = 90;
  let totalPages = 0;

  function applyZoom() {
    zoomVal.textContent = zoomPercent + '%';
    const baseWidth = Math.max(360, Math.min(viewport.clientWidth - 48, 920));
    const targetW = Math.max(260, Math.round((baseWidth * zoomPercent) / 90));
    document.querySelectorAll('.page-card').forEach((card) => {
      const natW = Number(card.dataset.w) || 1191;
      const natH = Number(card.dataset.h) || 1684;
      const targetH = Math.round((targetW * natH) / natW);
      card.style.width = targetW + 'px';
      card.style.height = targetH + 'px';
      const img = card.querySelector('img');
      if (img) {
        img.style.width = targetW + 'px';
        img.style.height = targetH + 'px';
      }
    });
  }

  function getAppBadge(name) {
    const n = (name || '').toLowerCase();
    if (n.includes('word')) return { text: 'W', bg: '#2b579a' };
    if (n.includes('excel')) return { text: 'X', bg: '#217346' };
    if (n.includes('powerpoint') || n.includes('ppt')) return { text: 'P', bg: '#d24726' };
    if (n.includes('wps')) return { text: 'W', bg: '#e13c39' };
    if (n.includes('edge')) return { text: 'E', bg: '#0078d7' };
    if (n.includes('chrome')) return { text: 'C', bg: '#1a73e8' };
    if (n.includes('夸克') || n.includes('quark')) return { text: 'Q', bg: '#2563eb' };
    if (n.includes('visual studio code') || n.includes('code')) return { text: 'VS', bg: '#007acc' };
    if (n.includes('记事本') || n.includes('notepad')) return { text: 'N', bg: '#475569' };
    return { text: (name || 'A').slice(0, 1).toUpperCase(), bg: '#4f46e5' };
  }

  // 事件绑定
  document.getElementById('filePathText').addEventListener('click', () => {
    vscode.postMessage({ type: 'copyPath' });
  });
  document.getElementById('btnRefresh').addEventListener('click', () => {
    vscode.postMessage({ type: 'refresh' });
  });
  document.getElementById('btnOpenDefault').addEventListener('click', () => {
    vscode.postMessage({ type: 'openDefault' });
  });
  document.getElementById('btnToggleMenu').addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu.classList.toggle('open');
  });
  document.getElementById('btnOpenSystemDialog').addEventListener('click', () => {
    openMenu.classList.remove('open');
    vscode.postMessage({ type: 'openWithDialog' });
  });
  document.getElementById('btnRevealMenu').addEventListener('click', () => {
    openMenu.classList.remove('open');
    vscode.postMessage({ type: 'revealInExplorer' });
  });
  document.getElementById('btnRevealQuick').addEventListener('click', () => {
    vscode.postMessage({ type: 'revealInExplorer' });
  });
  document.addEventListener('click', (e) => {
    if (!document.getElementById('openWithWrap').contains(e.target)) {
      openMenu.classList.remove('open');
    }
  });

  document.getElementById('btnZoomIn').addEventListener('click', () => {
    zoomPercent = Math.min(200, zoomPercent + 15);
    applyZoom();
  });
  document.getElementById('btnZoomOut').addEventListener('click', () => {
    zoomPercent = Math.max(40, zoomPercent - 15);
    applyZoom();
  });
  btnBackTop.addEventListener('click', () => {
    viewport.scrollTo({ top: 0, behavior: 'smooth' });
  });

  viewport.addEventListener('scroll', () => {
    btnBackTop.classList.toggle('show', viewport.scrollTop > 320);
    const cards = Array.from(document.querySelectorAll('.page-card'));
    if (!cards.length) return;
    const mid = viewport.scrollTop + viewport.clientHeight * 0.35;
    let cur = 1;
    for (let i = 0; i < cards.length; i++) {
      if (cards[i].offsetTop <= mid) cur = i + 1;
      else break;
    }
    pageCounter.textContent = cur + ' / ' + totalPages;
  });

  window.addEventListener('resize', applyZoom);

  // 接收扩展主进程消息
  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'apps') {
      appListContainer.innerHTML = '';
      if (!msg.apps || !msg.apps.length) {
        appListContainer.innerHTML = '<div style="padding:8px 10px;color:var(--fg-muted);font-size:12px;">未检测到额外应用，请点击下方“选择其他应用”</div>';
        return;
      }
      msg.apps.forEach((app) => {
        const btn = document.createElement('button');
        btn.className = 'menu-item';
        const badge = getAppBadge(app.name);
        const label = app.isDefault ? (app.name + ' (默认)') : app.name;
        btn.innerHTML = '<span class="menu-badge" style="background:' + badge.bg + ';">' + badge.text + '</span>'
          + '<span class="menu-label">' + label.replace(/</g, '&lt;') + '</span>';
        btn.addEventListener('click', () => {
          openMenu.classList.remove('open');
          vscode.postMessage({ type: 'openWithApp', exe: app.exe });
        });
        appListContainer.appendChild(btn);
      });
    } else if (msg.type === 'loading') {
      zoomBar.style.display = 'none';
      viewport.innerHTML = '<div class="state-box"><div class="spinner"></div><div style="font-weight:600;margin-bottom:6px;">'
        + (msg.forceRefresh ? '正在重新渲染最新文档...' : '正在高保真渲染文档页面...')
        + '</div><div style="font-size:12px;color:var(--fg-muted);">渲染完成后将自动展示全部页面</div></div>';
    } else if (msg.type === 'rendered') {
      totalPages = msg.pages.length;
      viewport.innerHTML = '';
      msg.pages.forEach((p) => {
        const card = document.createElement('div');
        card.className = 'page-card';
        card.dataset.w = String(p.width || 1191);
        card.dataset.h = String(p.height || 1684);
        const img = document.createElement('img');
        img.src = p.src;
        img.alt = 'Page ' + p.page;
        const tag = document.createElement('div');
        tag.className = 'page-tag';
        tag.textContent = '第 ' + p.page + ' / ' + totalPages + ' 页';
        card.appendChild(img);
        card.appendChild(tag);
        viewport.appendChild(card);
      });
      zoomBar.style.display = 'flex';
      pageCounter.textContent = '1 / ' + totalPages;
      applyZoom();
    } else if (msg.type === 'error') {
      zoomBar.style.display = 'none';
      viewport.innerHTML = '<div class="state-box"><div style="font-size:28px;margin-bottom:10px;">⚠️</div>'
        + '<div style="font-weight:600;margin-bottom:8px;">文档预览渲染失败</div>'
        + '<div style="font-size:12px;color:var(--fg-muted);word-break:break-all;margin-bottom:14px;">'
        + String(msg.message || '').replace(/</g, '&lt;')
        + '</div><div style="font-size:12px;">你仍可使用右上角“打开”或“📁 显示文件位置”按钮访问此文件。</div></div>';
    }
  });
</script>
</body>
</html>`;
  }
}

function activate(context) {
  const provider = new DocPreviewEditorProvider(context);
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider('docPreviewHarness.viewer', provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('docPreviewHarness.openPreview', (uri) => {
      const target = uri || vscode.window.activeTextEditor?.document.uri;
      if (target) {
        vscode.commands.executeCommand('vscode.openWith', target, 'docPreviewHarness.viewer');
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('docPreviewHarness.revealInExplorer', (uri) => {
      const target = uri || vscode.window.activeTextEditor?.document.uri;
      if (target && target.fsPath) {
        revealInExplorer(target.fsPath);
      }
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
