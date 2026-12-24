# Bilibili 视频音画不同步调整器

基于 Web Audio API 与 Canvas 帧缓冲，动态调节网页 HTML5 视频（如 B 站）的音画延迟，解决视频播放时的音画不同步问题。

> A lightweight Chromium (Edge / Chrome) Manifest V3 extension for fixing audio-video desync on HTML5 video players such as Bilibili, supporting bidirectional audio/video delay adjustment.

## 核心功能

- **音画不同步调节**
  - **正延迟（`> 0 ms`，声音超前）**：通过 Web Audio API `DelayNode`（支持最高 179.9 秒）延后声音输出。
  - **负延迟（`< 0 ms`，声音滞后）**：通过 `requestVideoFrameCallback` + `createImageBitmap` + Canvas 帧缓冲延后画面；覆盖层使用 `pointer-events: none` 且紧邻 `<video>` 元素，不遮挡弹幕与播放器控制栏，并内置 DRM / 跨域异常自动回退与内存保护。
- **记住延迟设置（B 站）**
  - 默认关闭。调好当前视频后打开齿轮菜单，勾选「记住延迟设置（B 站）」并允许访问 `https://www.bilibili.com/*`。拒绝授权仍可手动调节。
  - 开启后在浏览器本地保存最后成功设置的基础毫秒数，支持正负值。B 站切换视频、刷新或重启浏览器后自动应用，沿用倍速、平滑过渡和进度条同步偏好。浏览器限制自动播放时，可能需先点击页面才能启动音频处理。
  - 「重置」将记忆改为 0 ms。关闭开关会清除记忆并撤销自动访问权限，当前播放器的效果保留至重置或更换播放器。其他网站仍需手动调节，调节结果不会覆盖 B 站记忆。
- **随倍速自动调整延迟**
  - 点击左下角齿轮展开设置面板，该选项默认开启。
  - 无论通过播放器倍速菜单还是长按 `→` 触发 1.5x / 2x / 3x 等倍速，均自动按当前倍速缩放实际延迟。
- **暂停秒定格与进度条同步**
  - 视频暂停时立即冻结音频输出或画面帧消费。
  - 拖动进度条自动清理残留缓冲。

## 目录结构

```text
bili-audio-delay/
├── manifest.json   # Manifest V3 扩展清单与权限配置
├── popup.html      # 扩展弹窗界面
├── popup.js        # 弹窗交互、设置与可选站点授权
├── engine.js       # 手动调节和自动恢复共用的延迟引擎
├── restore.js      # B 站播放器加载和更换时恢复记忆
├── worklet.js      # 音频处理模块
└── icons/          # 扩展图标资源（16 / 32 / 48 / 128 px）
```

## 安装方式

### 方式一：Microsoft Edge 商店一键安装（推荐）

如果你使用的是 **Microsoft Edge** 浏览器，无需下载源码或开启开发者模式，直接前往官方商店页点击「获取」即可安装：

👉 [![Edge Add-ons](https://img.shields.io/badge/Microsoft%20Edge-Add--ons%20商店安装-0078D7?logo=microsoftedge&logoColor=white)](https://microsoftedge.microsoft.com/addons/detail/bilibili%E8%A7%86%E9%A2%91%E9%9F%B3%E7%94%BB%E4%B8%8D%E5%90%8C%E6%AD%A5%E8%B0%83%E6%95%B4%E5%99%A8/ifehkhlnadeiadcoikclolmlppgodekk?hl=zh-CN) 👈

### 方式二：本地加载安装（Chrome / Edge 通用）

1. 下载或克隆本仓库到本地目录。
2. 打开 Microsoft Edge（`edge://extensions/`）或 Google Chrome（`chrome://extensions/`）的扩展程序管理页面。
3. 开启右上角的 **开发人员模式**（Developer mode）。
4. 点击 **加载解压缩的扩展**（Load unpacked），选择本项目根目录（包含 `manifest.json` 的文件夹）。
5. 打开 Bilibili 或其他包含 HTML5 `<video>` 的网页，点击浏览器工具栏中的扩展图标即可开始调节。

## 隐私说明

本扩展所有逻辑均在用户本地浏览器中运行，使用 `activeTab`、`scripting` 与 `storage` 权限以向当前标签页注入调节脚本并保存本地设置。仅在开启记忆并授权后，扩展才会在 www.bilibili.com 自动加载处理脚本。记忆功能只保存一个延迟数值，不记录视频地址、标题或浏览历史，也不上传数据。

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
