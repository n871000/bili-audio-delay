# Bilibili 视频音画不同步调整器

> A lightweight Chromium (Edge / Chrome) Manifest V3 extension for fixing audio-video desync on HTML5 video players such as Bilibili, supporting bidirectional audio/video delay adjustment.

基于 Web Audio API 与 Canvas 帧缓冲，动态调节网页 HTML5 视频（如 B 站）的音画延迟，解决视频播放时的音画不同步问题。

## 核心功能与设计亮点

- **双向延迟调节（双引擎）**
  - **正延迟（`> 0 ms`，声音超前）**：通过 Web Audio API `DelayNode`（支持最高 179.9 秒）延后声音输出。
  - **负延迟（`< 0 ms`，声音滞后）**：通过 `requestVideoFrameCallback` + `createImageBitmap` + Canvas 帧缓冲延后画面；覆盖层使用 `pointer-events: none` 且紧邻 `<video>` 元素，不遮挡弹幕与播放器控制栏，并内置 DRM / 跨域异常自动回退与内存保护。
- **极简交互**
  - 提供 `-1500 ms ~ +1500 ms` 滑块（步长 `50 ms`）与 `-200 / -50 / +50 / +200 ms` 微调按钮。
  - 点击右上角延迟数值可原位输入任意整数延迟（范围不受滑块上下限限制）。
  - 支持一键 `重置` 归零；状态提示平时留白，仅在异常或大内存占用时提醒。
- **随倍速自动调整延迟**
  - 点击左下角齿轮展开设置面板，该选项默认开启。
  - 监听原生 `ratechange` 事件，无论通过播放器倍速菜单还是长按 `→` 触发 1.5x / 2x / 3x 等倍速，均自动按当前倍速缩放实际延迟。
- **暂停秒定格与进度条同步**
  - 视频暂停时立即冻结音频输出或画面帧消费。
  - 拖动进度条（监听 `seeked` 事件）自动清理残留缓冲。

## 目录结构

```text
bili-audio-delay/
├── manifest.json   # Manifest V3 扩展清单与权限配置
├── popup.html      # 扩展弹窗界面
├── popup.js        # 弹窗交互与注入页面的双引擎延迟控制逻辑
└── icons/          # 扩展图标资源（16 / 32 / 48 / 128 px）
```

## 本地安装方式

1. 下载或克隆本仓库到本地目录。
2. 打开 **Microsoft Edge**（`edge://extensions/`）或 **Google Chrome**（`chrome://extensions/`）的扩展程序管理页面。
3. 开启右上角的 **开发人员模式**（Developer mode）。
4. 点击 **加载解压缩的扩展**（Load unpacked），选择本项目根目录（包含 `manifest.json` 的文件夹）。
5. 打开 Bilibili 或其他包含 HTML5 `<video>` 的网页，点击浏览器工具栏中的扩展图标即可开始调节。

## 隐私说明

本扩展所有逻辑均在用户本地浏览器中运行，仅在本地使用 `activeTab`、`scripting` 与 `storage` 权限以向当前标签页注入调节脚本并保存本地设置，不会收集、存储或上传任何个人数据或浏览记录。

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
