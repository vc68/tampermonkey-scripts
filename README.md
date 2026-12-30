# 油猴脚本合集（Tampermonkey Userscripts）

自用油猴脚本，每个脚本都有固定的 raw 一键安装链接。**前提：浏览器已安装 Tampermonkey / Violentmonkey 扩展**，点链接会自动弹出安装页。

> 「一键自动粘贴」有独立仓库：[vc68/tampermonkey-auto-paste](https://github.com/vc68/tampermonkey-auto-paste)

## 脚本列表

| 脚本 | 版本 | 功能 | 一键安装 |
|---|---|---|---|
| B站自动网页全屏 | 1.1.0 | 播放视频自动进入「网页全屏」，每个视频仅首次，手动退出不拉回 | [安装](https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/bilibili-auto-fullscreen.user.js) |
| B站预取缓存 | 2.0.0 | 对 B 站 m4s 流做有界、低干扰的 Range 预取缓存，命中本地缓存直接返回 | [安装](https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/bilibili-prefetch-cache.user.js) |
| Gemini 下载最新图片组 | 1.0.0 | 一键下载 Gemini 最新回复里生成的全部图片（走官方全尺寸下载） | [安装](https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/gemini-download-latest-images.user.js) |
| X 隐藏已点赞的推文 | 1.0.0 | 隐藏 X/Twitter 里已点赞的推文（时间线/列表/搜索/通知），Alt+Shift+L 控制面板 | [安装](https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/x-hide-liked-tweets.user.js) |
| 哲风壁纸 · 无缝翻页 + 大图过滤 | 3.1.1 | 滚动到底自动续接下一页，只保留 ≥1MB 的图片，壁纸新标签页打开 | [安装](https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/haowallpaper-auto.user.js) |
| X 自动展开垃圾回复 | 1.0.0 | 自动点击「Show probable spam / 可能包含垃圾信息的回复」，Alt+Shift+X 临时开关 | [安装](https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/x-auto-expand-replies.user.js) |
| 腾讯元宝 下载最新图片组 | 1.0.0 | 一键把腾讯元宝最新一组生成图片逐张下载（走官方下载直链） | [安装](https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/yuanbao-download-latest-images.user.js) |
| 虎牙净化 · 免登录最高画质 | 1.1.0 | 虎牙全站去广告 + 拦 PCDN + 免登录最高画质 + 自动剧场模式 + 黑屏看门狗 | [安装](https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/huya-clean.user.js) |
| 豆包 / Dola 下载最新图片组 | 4.1.0 | 对最新已完成图片组执行下载（旧版走菜单、新版走悬停下载按钮） | [安装](https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/doubao-dola-download-latest-images.user.js) |
| 通义千问自动切换 Qwen4-Max | 6.0 | 仅当不是 Qwen4-Max 时自动切换，带重试上限与成功校验 | [安装](https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/qwen-auto-switch-max.user.js) |
| ChatGPT 自动关闭「文件仅添加到聊天」弹窗 | 1.0.0 | 上传文件触发存储不足提示时自动点击关闭，菜单可开关 | [安装](https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/chatgpt-dismiss-storage-dialog.user.js) |

## 更新机制

每个脚本的元数据块里都写入了固定链接：

```js
// @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/<文件名>.user.js
// @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/<文件名>.user.js
```

Tampermonkey 会按 `@updateURL` 自动检查更新，所以**发新版只需要改仓库里的文件并 push**，不需要发 Release，也不需要改链接。

## 目录

```
bilibili-auto-fullscreen.user.js              B站自动网页全屏
bilibili-prefetch-cache.user.js               B站预取缓存
gemini-download-latest-images.user.js         Gemini 下载最新图片组
x-hide-liked-tweets.user.js                   X 隐藏已点赞的推文
haowallpaper-auto.user.js                     哲风壁纸 无缝翻页 + 大图过滤
x-auto-expand-replies.user.js                 X 自动展开垃圾回复
yuanbao-download-latest-images.user.js        腾讯元宝 下载最新图片组
huya-clean.user.js                            虎牙净化 · 免登录最高画质
doubao-dola-download-latest-images.user.js    豆包 / Dola 下载最新图片组
qwen-auto-switch-max.user.js                  通义千问自动切换 Qwen4-Max
chatgpt-dismiss-storage-dialog.user.js        ChatGPT 自动关闭「文件仅添加到聊天」弹窗
```

维护约定见 [AGENTS.md](AGENTS.md)。
