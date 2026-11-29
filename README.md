# SeeGeo

在 Mac 上采集豆包网页版的完整回答、顶部搜索资料和正文引用，按批次导出 Excel 或 JSON。

[下载 SeeGeo v0.5.0](https://github.com/Xx-otaku/seegeo/releases/tag/v0.5.0) · [使用手册](docs/guide.md) · [版本记录](CHANGELOG.md)

## 安装和启动

需要 macOS 和 Google Chrome。从 Release 下载并解压源码，双击 `Setup.command` 安装，再双击 `Start.command` 启动。系统没有 Node.js 24 时，脚本会为项目准备独立运行环境。

打开本机面板 `http://127.0.0.1:4317`，在「豆包采集」中打开独立登录窗口，按页面提示登录或完成人工验证。可以用单题测试检查正文和信源；测试结果仅在当前面板展示。

## 日常使用

1. **问题库**。创建命名库，每行导入一题。选题后加入任务列表，未选题时加入当前库的全部启用题。改题或删题后，旧任务继续显示当时的原题。
2. **任务和调度**。手动批次点击「开始」。定时计划按问题库分别选择星期与当天的多个北京时间。定时到点自动入队，单次只采一道题。关停或休眠期间错过的时段显示在任务页，可逐条或勾选后补跑。
3. **豆包采集**。等待登录或验证时，处理后回任务页继续。采集异常自动重试三次，随后跳过。使用「一键重采异常」把结果补回原任务。删除任务会移除该任务对应的采集结果。
4. **数据存储**。按批次查看正文与两类信源，导出 Excel 或 JSON。JSON 适合交给 AI 和程序处理，Excel 的「回答」「信源」表用任务 ID 关联。

## 从旧版升级

退出旧版后，在新版目录运行 `Setup.command`，再运行 `Start.command`。首次启动会备份 SQLite，再把数据库升级到 v7。旧分组迁入同名问题库，未分组题目进入「默认问题库」。旧豆包结果可继续查看和导出。DeepSeek 和元宝的历史数据保存在原数据库，新版只采集豆包。

数据和独立 Chrome 登录目录默认位于 `~/Library/Application Support/seegeo`。迁移备份放在该目录的 `backups` 中。如需回退到 v0.4.2，先退出新版，再恢复迁移前的数据库备份。旧版全局计划保留在数据库里，各库的定时计划需要在新版重新设置。

## 本地开发

使用 Node.js 24。依次运行 `npm ci`、`npm run build` 和 `npm start`。运行自动测试前，先执行 `npx playwright install chromium`，再为测试设置单独的 `SEEGEO_DATA_DIR` 后运行 `npm test`。

[架构说明](docs/architecture.md) · [MIT License](LICENSE)
