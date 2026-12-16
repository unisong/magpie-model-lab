# 项目维护与发布约定（unisong/magpie-model-lab）

本仓库为 `unisong/magpie-model-lab`（独立个人维护的 Magpie 模型实验室插件，技术包名与本地数据目录保持 `magpie-pelican-bench` 兼容，不再与原上游同步）。

## 强制规则：有功能变动的提交时自动发布 Release

每当本仓库完成**功能变动**的验收并执行提交与推送（包括新增功能、用户可见的功能性优化或用户可见行为修复；仅改文档、注释、内部清理或纯测试的提交除外），须**自动迭代版本号并发布 GitHub Release**，无需用户另行提醒：

1. **版本递增规范**：
   - 单项功能新增、体验优化或修复：递增修订号（如 `1.2.0` → `1.2.1`）。
   - 多项重要功能组合迭代：递增次版本号（如 `1.2.x` → `1.3.0`）。
2. **必须同步更新的文件**：
   - `package.json`（`version`）
   - `ui/index.html`（`#header-version`、`#release-notes` 的 `aria-label`、`#version`）
   - `ui/release-notes.mjs`（顶部新增正式版本条目，按「更新 / 优化 / 修复」分节；同时可为上一版本补齐 GitHub 实际 `publishedAt`）
   - `CHANGELOG.md`（顶部新增同版本更新记录）
   - `docs/publishing.md`（更新发布版本示例与版本说明；必要时同步更新 `README.md` 增强能力列表）
   - `tests/release-notes.test.mjs`、`tests/changelog-ui.test.mjs`、`tests/phase-bd-delivery.test.mjs`（同步最新版本号与断言）
3. **发布前检查**：
   - 运行本次改动相关测试及 `tests/release-notes.test.mjs`、`tests/changelog-ui.test.mjs`、`tests/phase-bd-delivery.test.mjs`（Windows 下先规范 `$env:TEMP` 长路径）。
   - 静态检查（`node --check` 覆盖修改与全部 `.js`/`.mjs` 文件，必要时执行 `bun tools/check-static.mjs`）。
4. **提交、打标签与推送**：
   - 仅提交归属明确的本阶段及版本发布差异到 `main`。
   - 创建附注标签 `git tag -a vX.Y.Z -m "Release Model Lab X.Y.Z"`，并推送分支与标签：`git push origin main vX.Y.Z`。
5. **打包源码并发布 GitHub Release**：
   - 使用 `powershell -NoProfile -File tools/package.ps1 -OutputDirectory dist/release-X.Y.Z` 生成白名单源码包（自动排除 `AGENTS.md`、`dist/`、`.test-data/` 等非发行文件），并执行 `powershell -NoProfile -File tools/check-package.ps1 -Archive dist/release-X.Y.Z/magpie-pelican-bench-X.Y.Z.zip` 生成 `.zip.sha256` 并逐文件校验。
   - 使用 `node tools/release-notes.mjs X.Y.Z dist/release-X.Y.Z/release-notes-vX.Y.Z.md` 导出正式发行说明。
   - 执行 `gh release create vX.Y.Z dist/release-X.Y.Z/magpie-pelican-bench-X.Y.Z.zip dist/release-X.Y.Z/magpie-pelican-bench-X.Y.Z.zip.sha256 --repo unisong/magpie-model-lab --verify-tag --title "模型实验室 Model Lab X.Y.Z" --notes-file dist/release-X.Y.Z/release-notes-vX.Y.Z.md`。
6. **发布后核验与本机同步**：
   - 核验远端分支、标签解引用、`gh release view vX.Y.Z` 资产清单与发布时间。
   - 如本机 Magpie 已通过 `github:unisong/magpie-model-lab` 安装此插件，同步执行 `magpie plugin update github:unisong/magpie-model-lab`，并在**后续独立命令**核实 `127.0.0.1:3489` 服务存活与 `/api/bootstrap` 返回新版本号。

## 维护约束

- 保持零额外 npm 运行时依赖、前端零构建直接加载、尽量零新增常驻内存开销与后台定时器。
- 严格遵循阶段验收流程：开发改动先热部署本地供验收，待用户明确确认验收通过后，再按本文件规则提交、推送并自动发布 Release。
