# AGENTS.md — 给 AI 维护者的说明

本仓库是 **Tampermonkey / Violentmonkey 油猴脚本合集**，每个脚本是一个独立的 `.user.js` 文件，无构建步骤。

## 文件约定

- 文件名统一用 ASCII kebab-case，**必须以 `.user.js` 结尾**（Tampermonkey 靠后缀识别并弹出安装页）
- 文件名是固定安装链接的一部分，**不要重命名已发布的文件**，否则用户已安装的脚本无法更新
- 每个脚本元数据块必须包含：
  ```js
  // @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/<文件名>
  // @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/<文件名>
  ```

## 修改 / 发版

1. 直接修改对应 `.user.js` 文件，递增元数据里的 `@version`
2. 提交并 push 到 `main` 即可 —— Tampermonkey 会按 `@updateURL` 自动更新，无需发 Release
3. 更新 `README.md` 里对应脚本的版本号与功能描述
4. 验证：`curl -sI https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/<文件名>` 返回 200

## 新增脚本

1. 按上面的命名规则新建 `<name>.user.js`，补全 `@name/@namespace/@version/@description/@match/@grant` 与 `@downloadURL/@updateURL`
2. 在 `README.md` 的脚本列表与目录里各加一行
3. push 到 `main`

## 注意

- 仓库是公开的，脚本里不要写入 token、cookie、个人隐私信息
- 脚本必须自包含（不依赖仓库内其他文件，必要时用 `@require` 指向固定 raw 链接）
- 改动 `@match` / `@grant` 后需在浏览器实测：安装、菜单、快捷键、自动更新（Tampermonkey 面板点「检查更新」）
