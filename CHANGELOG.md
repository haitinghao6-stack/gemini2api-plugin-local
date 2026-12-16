## v1.4.5 — 2026-11-04（本地修复版）

- 新账号导入的标签改为必填，前端与后台均校验去除首尾空格后非空。
- POST 前读取已有账号，标签重复（含停用记录）时拒绝新增；不覆盖、不删除旧 cookies。
- 保留后端原有大小写语义；插件内并发导入仍由后台串行执行。

## v1.4.4 — 2026-11-04（本地修复版）

- 新增独立的 Go 账号导入入口：完整串/JSON 粘贴或浏览器读取，标签、备注、authuser 与面板 POST 一致；不删除旧账号、不自动检测、不改变绑定。
- 浏览器采集不再限制七项或按名称去重，按账号路径、当前窗口 Gemini 标签页的 cookie store 读取；不混入分区 cookies。
- 导入由后台串行处理，持久化无凭证的导入意图；响应丢失/服务器错误后阻止自动重复创建，需核对后解除。
- Go 旧有替换路径同样使用完整 cookie 采集，并按 authuser 选择路径。原地 PUT 仍取决于服务器支持。

## v1.4.3

- 本机缺少 Gemini 登录 Cookie，或 Go 检测明确返回无登录态时，在侧边栏顶部显示红色登录提示并将插件徽标设为 `!`。
- 登录后成功提交会自动清除提示；登录态告警期间不再显示绿色的 Cookie 匹配文案。

## v1.4.2

- Go 版优先原位更新 Cookie，保留账号 ID 和代理绑定；旧版接口返回 405/501 时沿用新建验证再删除的流程。
- Go 登录态检测失败时显示服务端原因与检测出口；原位更新失败会明确提示旧 Cookie 已被覆盖。

## v1.4.1

- Go 版取消 Cookie 变化和定时指纹比较触发的主动替换，只有账号失效才自动刷新页面并替换。
- 保留手动强制刷新和未完成事务的轮询恢复；页面不可刷新时不绕过刷新新增。
- 健康账号即使 Cookie 或数字 ID 变化，也不会自动新增记录。

# Changelog

## v1.4.0

- Go 版按标签绑定，使用现有新增、检测、删除 API 完成替换，无需修改服务端。
- 严格读取检测响应的 ok 字段；核对新记录、标签和最终列表后才记录替换成功。
- 保存非敏感替换进度，删除失败可继续；新增响应不确定时停止重复新增。
- 仅读取适用于 Gemini 页面 URL 的 Cookie，并保留备注、账号序号。
- 替换完成自动刷新侧边栏，未命中标签时显示实际标签列表。

## v1.3.0

- **主动同步**：后台顶层注册 `chrome.cookies.onChanged`，浏览器轮换 `__Secure-1PSIDTS` / `__Secure-1PSID` 后防抖约 10 秒读取 Cookie（**不刷新标签页**），推给绑定账号（未绑定按 PSID 匹配，匹配不到 / 匹配到多个就跳过，同一原因只记一条日志；绑定账号状态正常而本地 PSID 与中转站记录对不上时也跳过，不覆盖中转站上正常的会话，账号需要救火或手动强制刷新时仍照绑定提交）；只在 Cookie 指纹与上次成功推送不同时推（SHA-256 截断，不另存 Cookie 原值），同一账号至少间隔 60 秒；每次定时轮询兜底补推，防止 service worker 在防抖期间被回收而漏推
- **is_healthy 兼容**：`status == "expired"` 按要救处理；仍报 `active` 但 `is_healthy === false` 只对旧中转站（gemini2api v1.6.41～v1.6.43，`/admin/status` 没有 `keepalive_mode` 字段）按「会话失效」去救——v1.6.44 起被打回登录页的账号直接报 `expired`，仍报 `active` 但不健康是中转站自身的问题（网络抖动、5xx、刚启动），侧边栏显示「不健康」，不刷新也不提交；徽章计数、日志、侧边栏同口径；已禁用的账号不救也不推
- **请求头**：`PUT /admin/accounts/{id}/cookies` 与 `POST /admin/reload-cookies` 带 `X-Gemini2API-Keepalive: gemini2api-plugin/<版本>`；**需要 gemini2api ≥ v1.6.44** 才会据此把账号标为浏览器保活、停掉服务端轮换（旧版中转站忽略此头、主动同步照常；但 v1.6.41～v1.6.43 的服务端仍会自己轮换）
- 救火刷新标签页前先查冷却与 PSID：要救的账号都在冷却期、或（未绑定账号 ID 时）本地 PSID 与它们都对不上，就不刷新标签页（以前先刷新再跳过，会打断正在用的页面）
- 救火提交同样记录指纹，兜底补推不会重复推同一份 Cookie；轮询 / 主动同步 / 强制刷新串行执行；后台事件回调补齐 Promise 异常兜底（强制刷新、清空日志出错也会回复侧边栏）；同步提示的去重在中转站与浏览器重新一致或清空日志后重置，仍在持续的原因会再出现在日志里
- 纯逻辑抽到 `sync.js`，新增 `tests/`（Node 自带测试：`node --test tests/`，需 Node ≥ 22）

## v1.2.3

- **文档工具移出插件仓库**：删除 `gen_docs.py`、`doc-templates/`（维护者本地使用 `gemini2api-plugin-docs/` 目录，不推送 GitHub）
- 仓库内仅保留扩展运行文件 + 静态 `docs/` + `README.md` / `CHANGELOG.md`

## v1.2.2

- **修复无法加载扩展**：开发用目录 `_doc_templates` / `_gen_docs.py` 重命名为 `doc-templates` / `gen_docs.py`（Chrome 禁止 `_` 前缀除 `_locales` 外）
- **P3 安全**：`t()` substitution 预 `escapeHtml`；统一从 `i18n.js` 导出 `escapeHtml`

## v1.2.1

- **i18n 打磨**：日志账号状态翻译、HTTP 错误本地化、`maskCookie` 空值 i18n
- **布局**：侧边栏 Header/Cookie 栏窄屏防溢出；设置页 hint 块级排版
- **繁中润色**：「助手→幫手」「插件→擴充功能」
- **无障碍**：Cookie 操作按钮补 `aria-label`

## v1.2.0

- **全量 i18n**：插件 UI、manifest 名称/描述、动作日志支持 5 语（简中 / 繁中 / 英 / 日 / 韩），自动跟随 Chrome 浏览器语言
- 新增 `_locales/` 与 `i18n.js` 封装

## v1.1.0

- **账号 ID 绑定移至侧边栏**：每个浏览器实例在侧边栏顶部独立绑定账号 ID；设置页仅保留中转站共用配置（地址、API Key、轮询参数）
- 设置页入口改名为「中转站设置」

## v1.0.2

- 修复 `waitTabComplete` 缓存页竞态；`pollOnce` 并发互斥锁
- PUT 404 不再 fallback 到全局 reload（多账号安全）
- 提交 Cookie 后立即调用 `/admin/accounts/{id}/check` 验证
- 轮询日志去重；UI 显示 cooling_down / disabled / refreshing 状态
- popup HTML 全面转义

## v1.0.1

- 兼容 gemini2api v1.6.16+ PSID 脱敏匹配（首尾片段比对）
- 文档补充 ADMIN_API_KEY 说明
- 标签页加载完成后再读 Cookie；启动即 poll
- 移除未使用的 notifications 权限
