# SeeGeo 架构

Fastify 在本机提供静态 HTML、CSS、原生 JavaScript 和 API。修改请求核对 Host、Origin 与从 `/api/state` 获取的 token。SQLite 使用 WAL 和事务，浏览器会话由 Playwright 在独立的 Chrome profile 中维护。

- 问题库管理命名库、导入和题目编辑，调度配置随库保存。
- 任务和调度负责持久队列、计划时段、错过记录、暂停和异常重采。北京时间下的库 ID 与时段唯一，批次与时段写入同一事务。运行中的采集与定时检查独立，浏览器始终由一个执行者使用。重采回填原任务，正文和对应信源一起更新。
- 豆包采集只解析当前问答和由其触发的资料面板。顶部搜索和正文引用各自保存。原会话补采会先核对问题和已有正文。未能解析的来源保留相关证据。
- 数据存储维护 SQLite v7 迁移、历史记录和导出。JSON 以任务为单位，Excel 以任务 ID 关联回答与信源。删除任务同步清除回答、信源和尝试记录。

HTTP 接口按 `/api/libraries`、`/api/batches`、`/api/tasks`、`/api/missed-slots`、`/api/doubao`、`/api/results` 和 `/api/export` 组织。
