# AGENTS.md — dualtran-vscode 协作者铁律

本文件对在本仓库工作的任何 agent/协作者生效。完整产品规范见
`DualTran-manage/host-conformance/SPEC.md` v2；本仓库的 `conformance.json` 声明了
宿主 id、payload 生成器与平台上限。

## 宿主一致性铁律（最高优先级）

任何翻译/设置 UI 改动必须满足五条产品规则：

1. 目标语言、AI provider、AI model 三处一律选择器；禁止让用户输语言代码/provider id/model id。
2. **provider 列表 = 内建 + models.dev 合并成单一字母序列表**；禁止 divider / disabled 分隔项 /
   `──── More ────`；别名去重；自定义 provider 最后。model 列表按 provider 联动、按标签排序，
   自定义 model 最后。
3. endpoint 的 **value**（不是 placeholder）随 provider 自动带入；用户改过的值不被覆盖。
4. 推理强度默认哨兵 `lowest`，请求前解析 `none → minimal → low`；模型未声明则不发参数。
5. 界面文字全部走 i18n；平台上限只能写进 `conformance.json` 的 `platformLimits` 并给证据。

## 门禁

```bash
node --test tests/*.test.js
npm run conformance
npm run package
```

- 改设置 UI 必须同时更新 payload 测试；禁止删除断言来“修绿”。
- `npm run conformance` 先跑 12 个内置反例（阴性对照），再校验真实控件；CI 必须运行。
- 旧分组「内建 → 分隔 → models.dev」已于 2026-11-11 被用户口径废止，不要恢复。
- 平台限制只能写在 `conformance.json`，不能口头豁免；新宿主没有 gate 不得发版。

## AI 设置面板（0.2.1 起）

- `dualtran.ai.provider/model/endpoint/reasoning` **不再**出现在 `contributes.configuration`：
  VS Code 的 settings schema 是静态 JSON，enum 不能运行时生成、也不能让 model 依赖 provider。
  四个键存在扩展的 `globalState`（`context.globalState` 的 `ai` 对象），唯一 UI 是
  `dualtran.openSettings`（webview 面板，`src/settings-model.js` 同时供面板、测试与
  conformance payload 使用）。**不要**把它们加回 schema，也不要再声明 R2/R3 platformLimit。
- 旧的 `settings.json` 值在首次 activate 时由 `migrateAiSettings()` 一次性导入。
- 运行时文案：`t("camelCaseKey")` 先经 `package.nls.json` 换成英文原文，再交给 `l10n.t`
  （l10n bundle 以英文原文为键，直接传 key 会显示成 key 名）。

## 两条基础设施铁律（0.2.2 起）

1. **网络路径必须经宿主验证**：`fetch` 在扩展宿主里会走 VS Code 的代理栈（用户机器上 `http.proxy`
   指向已停用的 7890 时全部请求失败）。目录/模型列表必须有构建期快照兜底，任何"能拉到"的结论
   都要在扩展宿主里（e2e 的 `DT_CATALOGUE_URL` → mock）证明，不能只测 node 直连。
2. **provider 列表必须能力驱动**：面板只能列出「有非模板 api，或 npm 属于内置 SDK」的 provider
   （`src/capability.js`）；每次新增 provider 来源，`tests/capability.test.js` 必须能对快照里
   每一条解析出 dialect，否则不许发版。
