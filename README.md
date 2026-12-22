# 归档清理

DSH 内置的「归档」只是把会话从侧边栏隐藏：会话日志、投影缓存、工作区记账与归档标记都还留在磁盘上，而且侧栏没有删除入口。本插件在 **设置 → 归档清理** 里补一页，列出全部归档会话并支持永久删除。

> DeepSeek Harness 社区插件 · [github.com/xianyu1220/dsh-archive-cleaner](https://github.com/xianyu1220/dsh-archive-cleaner)

## 安装

```shell
dsh plugin --profile desktop add github:xianyu1220/dsh-archive-cleaner
```

或在 **设置 → 插件 → 添加插件** 里填仓库地址：

```
https://github.com/xianyu1220/dsh-archive-cleaner
```

装好后刷新页面；首次安装 Host 半若没有生效，重启一次 DSH。

## 功能

- 按工作区分组列出全部归档会话：标题、体积、最后活动时间、日志是否还在。
- 顶部全选、组头全选本组、逐条勾选，实时显示已选条数与总体积。
- 删除前二次确认，确认后逐条执行并报告成功 / 失败原因。
- **侧栏会话行菜单**：任意会话的「…」菜单里多一项「永久删除」，未归档的会话也能直接删（确认弹窗后执行），不用先归档再进设置页。
- 删除走公开接口：工作区记账用 `Workspace.detachSession`，归档标记用 `workspaceRegistry.unarchiveSession`，置顶用 `unpinSession`，不手改 `workspace.json`。

## 使用

1. 打开 **设置 → 归档清理**。
2. 勾选要删除的会话（全选或按工作区分组）。
3. 点「删除所选」→「确认删除」。

或者直接在侧栏：把鼠标移到任意会话行 →「…」→「永久删除」→ 确认。

## 删除范围

| 项目 | 是否删除 |
|---|---|
| 会话日志目录 `<DSH_HOME>/sessions/<workspace>/<session>/` | ✅ |
| 投影缓存行 `<DSH_HOME>/storages/session_projcache/sessions/<session>.json` | ✅ |
| 工作区记账（`Workspace.detachSession`） | ✅ |
| 归档标记（`workspaceRegistry.unarchiveSession`） | ✅ |
| 附件、请求图缓存、工作区产出文件 | ❌ 不动 |
| 定时任务 | ❌ 不动 |

## 限制

- 只能删除**归档集合中**的会话；要删活动会话请在侧栏会话行「…」→「永久删除」。
- **删除即时生效**：会话若仍驻留内存，会先被归档（立刻从侧栏隐藏，避免掉进「未分组」），再删磁盘文件；它的记账与归档标记写入 `storages/archive-cleaner/pending.json`，在会话退出内存或下次启动时自动回收，不需要你手动重启。
- 会话仍在运行工作时拒绝删除（先停止再删）。
- 工作区文件与附件没有归属记录，插件不会按时间戳猜测，一律不碰。
- 删除不可撤销。

## 实现

- `index.js`：Host 半，注册 `GET /plugins/archive-cleaner/state` 与 `POST /plugins/archive-cleaner/delete`。
- `lib/cleaner.js`：纯函数（ID 校验、路径边界、日志目录发现、体积统计、投影缓存读取、分组）。
- `client.js`：浏览器半，注册 `settings.section` 页面。
- `test/cleaner.test.mjs`：`node --test` 单测，全部在临时目录里跑。
