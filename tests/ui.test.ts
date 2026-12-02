import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { AnalysisExport } from "../server/analysis-export.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { appFor } from "../server/api.js";
import { Data } from "../server/data.js";
import { Libraries } from "../server/libraries.js";
import { Queue } from "../server/queue.js";
import { defaultMode } from "../server/doubao.js";
import { createServer } from "node:net";
import { once } from "node:events";
import type { Capture } from "../server/types.js";

test("browser follows SeeGeo modules from import to source export", {timeout:30000}, async () => {
  const socket=createServer();
  socket.listen(0,"127.0.0.1");
  await once(socket,"listening");
  const port=(socket.address() as {port:number}).port;
  await new Promise<void>(resolve=>socket.close(()=>resolve()));
  const data=new Data(":memory:");
  const libraries=new Libraries(data);
  const collect=async ():Promise<Capture>=>({
    answer:"示例正文",html:"",model:null,sourceStatus:"extracted",
    mode:{...defaultMode,sourceEvidence:{reported:3,visible:1,citations:"present",groups:[
      {group:1,keywords:["示例"],reported:3,visible:1,resolved:1,missing:[]},
    ]}},
    sources:[
      {kind:"search",url:"https://example.org/search",order:1,site:"example.org",snippet:"",title:"搜索资料"},
      {kind:"citation",url:"https://example.org/1",order:1,site:"example.org",snippet:"",title:"示例来源"},
    ],
    conversationUrl:"https://www.doubao.com/chat/example",
    startedAt:new Date().toISOString(),finishedAt:new Date().toISOString(),
  });
  const queue=new Queue(data,libraries,{fresh:collect,restore:collect,check:async()=> "ready" as const,login:async()=> "ready" as const,state:"ready",close:async()=>{},interrupt:async()=>{}});
  const folder=await mkdtemp(join(tmpdir(),"seegeo-analysis-ui-"));
  let finishAnalysis!:()=>void;
  const analysisCanFinish=new Promise<void>(resolve=>{finishAnalysis=resolve;});
  const analysis=new AnalysisExport(folder,{ready:()=>true,run:async (_input,output)=>{
    await analysisCanFinish;
    const book=new ExcelJS.Workbook();
    book.addWorksheet("总览").addRow(["分析完成"]);
    await book.xlsx.writeFile(output);
  }});
  const app=await appFor(data,libraries,queue,port,true,analysis);
  await app.listen({host:"127.0.0.1",port});
  const browser=await chromium.launch();
  try {
    const page=await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}`);
    assert.equal(await page.getByRole("navigation").getByRole("link").count(),5);
    await page.getByRole("link",{name:"已投放信源"}).click();
    await page.getByLabel("已投放链接").fill("https://notes.example.org/article");
    await page.getByRole("button",{name:"添加",exact:true}).click();
    await page.getByRole("heading",{name:"example.org（1）"}).waitFor();
    await page.getByRole("link",{name:"问题库"}).click();
    await page.getByRole("button",{name:"新建问题库"}).click();
    await page.getByLabel("名称").fill("A");
    await page.getByRole("button",{name:"保存",exact:true}).click();
    await page.getByRole("textbox",{name:"导入问题"}).fill("第一题\n第二题");
    await page.getByRole("button",{name:"导入",exact:true}).click();
    await page.getByText("已导入 2 条，跳过 0 条重复问题").waitFor();
    await page.getByRole("button",{name:"加入任务列表"}).click();
    const dialog=page.getByRole("dialog");
    await dialog.getByLabel("数据类型").selectOption("基线诊断");
    await dialog.getByLabel("问题集属性").selectOption("非核心问题");
    await dialog.getByRole("button",{name:"保存",exact:true}).click();
    await page.getByText(/已创建，等待开始/).waitFor();
    await page.getByRole("link",{name:"任务和调度"}).click();
    await page.getByRole("button",{name:"新建定时规则"}).click();
    await dialog.getByLabel("数据类型").selectOption("验收测试");
    await dialog.getByRole("checkbox",{name:"A（2 题）"}).check();
    await dialog.getByLabel("问题集属性").selectOption("核心问题");
    await dialog.getByLabel("每题次数").fill("2");
    await dialog.getByLabel("规则名称").fill("页面验收");
    const future = new Date(Date.now()+86400000+8*3600000).toISOString().slice(0,16).replace("T"," ");
    await dialog.getByLabel("执行日期时间（北京时间）").fill(future);
    await dialog.getByRole("button",{name:"保存",exact:true}).click();
    await page.getByText("定时规则已保存").waitFor();
    assert.equal(queue.rules.list()[0].total,1);
    assert.equal(queue.rules.list()[0].config.libraries[0].runs,2);
    await page.getByRole("row",{name:/页面验收/}).getByRole("button",{name:"编辑"}).click();
    assert.equal(await dialog.getByLabel("执行日期时间（北京时间）").inputValue(),future);
    await dialog.getByRole("button",{name:"取消",exact:true}).click();
    await page.getByRole("button",{name:"v1",exact:true}).click();
    await page.getByRole("dialog").getByText("本批选中").waitFor();
    await page.getByRole("dialog").getByText("第一题").waitFor();
    await page.getByRole("button",{name:"关闭",exact:true}).click();
    await page.getByRole("button",{name:"开始",exact:true}).click();
    await page.getByRole("link",{name:"豆包采集"}).click();
    await page.getByText("已登录").waitFor();
    await page.getByRole("link",{name:"数据存储"}).click();
    await page.getByRole("button",{name:"第一题"}).click();
    await page.getByText("示例正文").waitFor();
    await page.getByText("豆包报告 3 篇，网页可见并已采集 1 条",{exact:true}).waitFor();
    await page.getByText("采集环境",{exact:true}).click();
    await page.getByText("历史未记录",{exact:true}).waitFor();
    assert.equal(data.batchRows()[0].data_type,"基线诊断");
    assert.equal(data.batchRows()[0].question_set_type,"非核心问题");
    const task=data.taskRows().find(row=>row.question_text==="第一题");
    assert.equal(task?.status,"succeeded");
    assert.equal(task?.attempts,1);
    assert.equal(await page.getByRole("link",{name:"https://example.org/1"}).getAttribute("href"),"https://example.org/1");
    assert.match((await page.getByRole("link",{name:"导出 JSON"}).getAttribute("href")) || "",/results\.json\?batchId=/);
    await page.getByLabel("目标品牌").fill("示例品牌");
    await page.getByLabel("已确认的别名").fill("示例别名");
    await page.getByLabel("DeepSeek API Key").fill("test-deepseek");
    await page.getByLabel("百炼 API Key").fill("test-bailian");
    await page.getByLabel("百炼 System One 地址").fill("https://test.maas.aliyuncs.com/compatible-mode/v1/systemone");
    await page.getByRole("button",{name:"保存凭证"}).click();
    await page.getByText("分析服务凭证已保存").waitFor();
    await page.getByRole("button",{name:"导出分析 Excel",exact:true}).click();
    await page.getByText("已处理 0 / 2 条回答").waitFor();
    assert.equal(await page.getByRole("progressbar",{name:"分析导出进度"}).getAttribute("max"),"2");
    await page.reload();
    const downloaded=page.waitForEvent("download");
    finishAnalysis();
    assert.equal((await downloaded).suggestedFilename(),"seegeo-results-analysis.xlsx");
    await page.getByRole("link",{name:"重新下载分析 Excel"}).waitFor();
    const libraryId=libraries.all()[0].id;
    const legacy=queue.create(libraryId);
    data.completeTask(data.taskRows(legacy)[0].id,await collect());
    await page.getByRole("link",{name:"任务和调度"}).click();
    const exportButton=page.getByRole("button",{name:"导出所选"});
    await exportButton.waitFor();
    assert.equal(await exportButton.isDisabled(),true);
    await page.getByLabel("全选筛选范围").check();
    await exportButton.click();
    const summary=page.getByText(/可导出 3 条记录/);
    await summary.waitFor();
    await page.getByRole("heading",{name:"补齐后可以导出"}).waitFor();
    assert.equal(await page.getByRole("button",{name:"导出 Excel"}).count(),0);
    const labelSection=page.getByRole("heading",{name:new RegExp("任务 #"+legacy)}).locator("..");
    await labelSection.getByLabel("数据类型").selectOption("验收测试");
    await labelSection.getByLabel("问题集属性").selectOption("核心问题");
    await labelSection.getByRole("button",{name:"保存导出标签"}).click();
    await page.getByText("导出标签已保存").waitFor();
    await summary.waitFor();
    await page.getByLabel("导出范围").selectOption("");
    await page.getByRole("link",{name:"导出 Excel"}).waitFor();
    await page.getByLabel("导出范围").selectOption("selected");
    await page.reload();
    await summary.waitFor();
    await page.getByRole("checkbox",{name:new RegExp("#"+legacy)}).uncheck();
    await page.getByText(/可导出 2 条记录/).waitFor();
    const [file]=await Promise.all([page.waitForEvent("download"),page.getByRole("button",{name:"导出 JSON"}).click()]);
    assert.equal(file.suggestedFilename(),"seegeo-results.json");
    const stream=await file.createReadStream();
    const chunks=[];
    for await (const chunk of stream) chunks.push(chunk);
    const merged=JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(merged.records.length,2);
    assert.ok(merged.records.every((record:{dataType:string})=>record.dataType==="基线诊断"));
  } finally {
    finishAnalysis();
    await browser.close();
    await queue.stop();
    await app.close();
    data.close();
    await rm(folder,{recursive:true,force:true});
  }
});

test("采集浏览器读取模式和公开模型，并容忍 IP 服务不可用",async () => {
  const {observeEnvironment,networkEndpoint}=await import("../server/environment.js");
  const browser=await chromium.launch();
  try {
    const context=await browser.newContext();
    const page=await context.newPage();
    await page.setContent('<button data-testid="chat_input_action_model" title="模型：测试模型；版本：v2">快速</button>');
    let requests=0;
    await context.route(networkEndpoint,route=>{
      requests++;
      if (requests >= 3) return route.fulfill({status:429});
      return route.fulfill({json:{ip:`192.0.2.${requests}`,country_name:"测试国家",region:"测试省",city:"测试市"}});
    });
    const signal=new AbortController().signal;
    const disabled=await observeEnvironment(page,signal,false);
    assert.equal(disabled.network.status,"disabled");
    assert.equal(requests,0);
    const first=await observeEnvironment(page,signal,true);
    assert.equal(first.answerMode,"快速");
    assert.equal(first.modelName,"测试模型");
    assert.equal(first.modelVersion,"v2");
    assert.equal(first.network.ip,"192.0.2.1");
    assert.match(first.browser ?? "",/Chrome/);
    await page.setContent('<button data-testid="chat_input_action_model">快速</button>');
    const second=await observeEnvironment(page,signal,true);
    assert.equal(second.modelStatus,"undisclosed");
    assert.equal(second.network.ip,"192.0.2.2");
    await page.setContent('<main></main>');
    const failed=await observeEnvironment(page,signal,true);
    assert.equal(failed.modelStatus,"unavailable");
    assert.equal(failed.network.status,"unavailable");
    assert.equal(context.pages().length,1);
  } finally { await browser.close(); }
});
