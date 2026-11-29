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

test("browser follows all four modules from import to source export", {timeout:30000}, async () => {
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
  const app=await appFor(data,libraries,queue,port);
  await app.listen({host:"127.0.0.1",port});
  const browser=await chromium.launch();
  try {
    const page=await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}`);
    assert.equal(await page.getByRole("navigation").getByRole("link").count(),4);
    await page.getByRole("button",{name:"新建问题库"}).click();
    await page.getByLabel("名称").fill("A");
    await page.getByRole("button",{name:"保存",exact:true}).click();
    await page.getByRole("textbox",{name:"导入问题"}).fill("第一题\n第二题");
    await page.getByRole("button",{name:"导入",exact:true}).click();
    await page.getByText("已导入 2 条，跳过 0 条重复问题").waitFor();
    await page.getByRole("button",{name:"加入任务列表"}).click();
    await page.getByRole("link",{name:"任务和调度"}).click();
    await page.getByRole("button",{name:"开始",exact:true}).click();
    await page.getByRole("link",{name:"豆包采集"}).click();
    await page.getByText("已登录").waitFor();
    await page.getByRole("link",{name:"数据存储"}).click();
    await page.getByRole("button",{name:"第一题"}).click();
    await page.getByText("示例正文").waitFor();
    await page.getByText("豆包报告 3 篇，网页可见并已采集 1 条",{exact:true}).waitFor();
    const task=data.taskRows().find(row=>row.question_text==="第一题");
    assert.equal(task?.status,"succeeded");
    assert.equal(task?.attempts,1);
    assert.equal(await page.getByRole("link",{name:"https://example.org/1"}).getAttribute("href"),"https://example.org/1");
    assert.match((await page.getByRole("link",{name:"导出 JSON"}).getAttribute("href")) || "",/results\.json\?batchId=/);
  } finally {
    await browser.close();
    await queue.stop();
    await app.close();
    data.close();
  }
});
