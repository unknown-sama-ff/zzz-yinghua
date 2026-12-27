# DESIGN.md — 影画工坊前端设计规范与视觉验收标准

> **强制规则**：在新建或修改本项目任何前端页面、布局或组件前，必须先完整阅读本文件并严格引用统一 Design Tokens。禁止在新增或重构样式中写死脱离刻度的任意像素值；修改完成后必须执行真实渲染截图与视觉核查，发现问题立即修正。

---

## 1. 项目定位与锁定设计体系

- **项目名称**：`影画工坊（Yinghua Workshop / zzz-yinghua）`
- **产品定位与目标用户**：面向二次元与角色创作者的 C 端视觉创作工作室（首页展厅 + 角色素材/影画/海报工坊 + 表情包工坊 + 美图拼图 + 画廊/反推/本地降噪 + 自由创作悬浮工作台）
- **技术栈**：`React 18 + TypeScript + Vite + Tailwind CSS + Zustand + 原生 CSS 自定义属性`
- **锁定设计轨道**（唯一主轨道，严禁混用其他体系）：
  - `[x] Track A`：Apple HIG + Material Design 3（消费级 / 展厅与创作 Web App / 移动端优先触控标准），并与站点既有深色动态角色主题令牌（`--zzz-*`、`--studio-*`）融合
- **单一 Token 来源文件**：
  - 布局/间距/圆角/字号/触控与动效刻度：[src/styles/design-tokens.css](file:///d:/Desktop/zzz-yinghua/src/styles/design-tokens.css)
  - 动态角色配色与深色表面令牌：[src/styles/index.css](file:///d:/Desktop/zzz-yinghua/src/styles/index.css) 与 [src/styles/studio.css](file:///d:/Desktop/zzz-yinghua/src/styles/studio.css)

---

## 2. 栅格布局与响应式断点

> 沿用 Track A（Material Design 3 + Apple HIG）与站点既定断点语义，保持单体系一致。

| 断点名 | 视口范围 | 列数 | 外边距 Margin | 列间距 Gutter | 布局形态 |
| :--- | :--- | :-: | :-: | :-: | :--- |
| `compact` | `< 600px`（`390px` 基准） | 4 / 单列 | `16px–20px` | `16px` | 单栏堆叠 + 顶栏主操作与横向可滚导航 + `≥ 44px` 触控区 |
| `medium` | `600px–850px`（`768px` 基准） | 8 / 双列 | `24px` | `20px–24px` | 双行顶栏（品牌+操作 / 导航行）+ 双列展厅与表单 |
| `expanded` | `851px–1280px` | 12 | `24px–32px` | `24px` | 宽屏工作区 + 自动换行导航条 |
| `large` | `> 1280px`（`1440px` 基准） | 12 | `40px`（容器上限 `1400px`） | `24px–28px` | 单行完整顶栏 + 展厅非对称头图 + 双栏创作工作台 |

- **容器与防溢出硬规则**：
  - 禁止使用 `width: 100vw` 撑满页面（改用 `100%` / `calc(100% - ...)`）；移动端满屏容器使用 `100dvh`。
  - 所有含长文本、卡片或横向滚动条的 Flex/Grid 子项必须设置 `min-inline-size: 0`（`min-width: 0`）。
  - 顶栏品牌名、操作按钮与导航链接使用 `white-space: nowrap; flex-shrink: 0;`，禁止挤成单字竖排。

---

## 3. 统一 Design Tokens（禁止新增魔法数字）

新增与改造组件样式必须严格引用 [src/styles/design-tokens.css](file:///d:/Desktop/zzz-yinghua/src/styles/design-tokens.css) 及动态主题变量：

- **间距刻度（4px / 8px 节奏）**：`--space-0 (0px)`、`--space-1 (4px)`、`--space-1-5 (6px)`、`--space-2 (8px)`、`--space-3 (12px)`、`--space-4 (16px)`、`--space-5 (20px)`、`--space-6 (24px)`、`--space-8 (32px)`、`--space-12 (48px)`。优先由父容器 `gap` 控制兄弟间距。
- **圆角刻度**：`--radius-xs (8px)`、`--radius-sm (12px)`、`--radius-md (16px)`、`--radius-lg (24px)`、`--radius-pill (9999px)`。
- **字号与行高**：`--text-xs (0.8125rem / 13px)`、`--text-sm (0.875rem / 14px)`、`--text-base (1rem / 16px)`、`--text-lg (1.125rem / 18px)`、`--text-xl (1.5rem / 24px)`；`--leading-tight (1.2)`、`--leading-snug (1.35)`、`--leading-normal (1.6)`。正文与引导说明字号不低于 `13px–14px`（`≥ 12px` 底线），且严禁缩小 `html` 根字号。
- **控件高度与触控热区**：`--control-h-sm (36px)`、`--control-h-md (40px)`、`--control-h-lg (48px)`、`--touch-target-min (44px)`、`--touch-target-comfort (48px)`。移动端（`≤ 600px`）所有可交互按钮热区必须 `≥ 44×44px`。
- **动态角色配色协同**：
  - 强调色与主操作严格引用 `--zzz-primary`、`--zzz-text-on`、`--studio-highlight`、`--zzz-panel`、`--zzz-ink`、`--zzz-text`、`--studio-secondary`、`--studio-rule`，保证用户上传任意角色立绘换色后，浮层与引导卡片对比度仍满足 WCAG AA（`≥ 4.5:1`）。
- **动效与减少动态偏好**：`--motion-fast (180ms cubic-bezier(0.2, 0.8, 0.2, 1))`；在 `@media (prefers-reduced-motion: reduce)` 下关闭所有位移与过渡动画。

---

## 4. 对齐、视觉层级与浮层引导规范

1. **关键线对齐（Key lines）**：顶栏品牌、导航链接与右侧操作按钮垂直居中对齐；新手引导灯泡按钮固定位于顶栏操作区最右侧（以及「自由创作」悬浮窗口顶栏右侧），视觉权重克制、清晰易认。
2. **原生顶层浮层（Modern Web Guidance）**：新手引导遮罩与引导卡片使用原生 `<div popover="manual">` + `<dialog popover="manual">` 进入浏览器 Top Layer，配合聚光灯镂空与动态视口定位，且保留非 Popover 浏览器的 `z-index` 优雅降级。
3. **不抢焦点、不遮操作**：首次自动弹出引导时**不劫持页面焦点**；主动点击灯泡或翻页时将焦点移入卡片主按钮；打开设置/赞助/放大预览/局部重绘等模态层时自动收起引导；关闭引导时将焦点归还触发灯泡。
4. **留白与按钮层级**：引导卡片采用「组内紧（`8px–12px`）、组间疏（`16px–20px`）」节奏，每张卡片仅 1 个高对比主按钮（「下一步 / 完成引导」），次级操作（「跳过引导」「上一步」）保持轻盈克制。

---

## 5. 视觉验收与自动修正流程（每次改动必跑）

1. 启动本地开发服务或预览构建产物（如 `npm run build` + `npx vite preview` 或 `npm run dev`）。
2. 运行三端视觉检查（`1440×900` 桌面、`768×1024` 平板、`390×844` 移动），覆盖引导开启态、关闭态、关键子页面及自由创作窗口：
   - `0px` 横向溢出（`scrollWidth <= clientWidth`）
   - `0` 控制台错误与未捕获异常
   - 顶栏单行/换行对齐无挤压，灯泡稳居最右侧且移动端触控热区 `≥ 44×44px`
   - 聚光灯与气泡卡片完整落在视口安全区内，不遮挡高亮目标与关闭按钮
3. 逐张用文件工具打开真实渲染截图肉眼复核，发现任何轻微错位、裁切、拥挤或对比度问题立即修正并复测，直至三端全项 PASS。
