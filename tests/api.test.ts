import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalysisExport } from "../server/analysis-export.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { appFor } from "../server/api.js";
import { Data } from "../server/data.js";
import { Libraries } from "../server/libraries.js";
import { Queue } from "../server/queue.js";
import { defaultMode } from "../server/doubao.js";
import { CollectorError, type Capture } from "../server/types.js";
import { setTimeout as delay } from "node:timers/promises";

const capture = (answer = "正文", sourceStatus: Capture["sourceStatus"] = "extracted"): Capture => ({
  answer,html:"",model:null,mode:defaultMode,sourceStatus,
  sources:[{kind:"citation",url:"https://example.org/story",site:"example.org",title:"信源",snippet:"",order:1}],
  conversationUrl:"https://www.doubao.com/chat/test",startedAt:new Date().toISOString(),finishedAt:new Date().toISOString(),
});
function setup(fresh = async () => capture(), restore = async () => capture()) {
  const data = new Data(":memory:");
  const libraries = new Libraries(data);
  const collector = { fresh, restore, state:"ready",check:async () => "ready" as const, login:async () => "ready" as const,interrupt:async () => {},close:async () => {} };
  const queue = new Queue(data,libraries,collector);
  return { data,libraries,queue,collector };
}
async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.ok(check(),"期望状态未出现");
}
test("API isolates libraries, snapshots questions and exports matched XLSX/JSON records", async () => {
  const {data,libraries,queue} = setup(async () => {
    const result = capture();
    result.sources.push(
      {kind:"search",url:"https://example.org/search",site:"example.org",title:"搜索资料",snippet:"",order:1},
      {kind:"citation",url:"https://example.org/second-reference",site:"example.org",title:"另一条正文引用",snippet:"",order:2},
    );
    return result;
  });
  const app = await appFor(data,libraries,queue,4317,false);
  const host = "127.0.0.1:4317";
  const state = await app.inject({url:"/api/state",headers:{host}});
  const token = state.json().token;
  const send = (url:string,method:"GET"|"POST"|"PATCH"|"DELETE"|"PUT" = "GET",payload?:object) =>
    app.inject({url,method,headers:{host,"x-seegeo-token":token},payload});
  try {
    assert.equal((await app.inject({url:"/api/libraries",method:"POST",headers:{host},payload:{name:"A"}})).statusCode,403);
    assert.equal((await app.inject({url:"/api/libraries",method:"POST",headers:{host,origin:"https://example.org","x-seegeo-token":token},payload:{name:"A"}})).statusCode,403);
    const a = (await send("/api/libraries","POST",{name:"A"})).json().id;
    const b = (await send("/api/libraries","POST",{name:"B"})).json().id;
    assert.deepEqual((await send(`/api/libraries/${a}/questions`,"POST",{text:"同一个问题\n\n同一个问题\n第二题"})).json(),{added:2,skipped:1});
    assert.deepEqual((await send(`/api/libraries/${b}/questions`,"POST",{text:"同一个问题"})).json(),{added:1,skipped:0});
    assert.equal((await send(`/api/libraries/${a}/question-set-type`,"PUT",{questionSetType:"核心问题"})).statusCode,200);
    const batch = (await send("/api/batches","POST",{dataType:"基线诊断",libraries:[{libraryId:a,questionSetType:"核心问题",runs:1}]})).json().id;
    assert.equal(data.batchRows()[0].question_set_type,"核心问题");
    await send(`/api/libraries/${a}/question-set-type`,"PUT",{questionSetType:"非核心问题"});
    assert.equal(data.batchRows()[0].question_set_type,"核心问题");
    assert.equal((await send(`/api/batches/${batch}/export-labels`,"PUT",{dataType:"常规监测W1D1",libraries:[{id:data.taskLibraries(batch)[0].id,questionSetType:"核心问题"}]})).statusCode,200);
    const initial = data.taskRows(batch);
    assert.equal(initial.length,2);
    assert.equal(data.batchRows()[0].control_state,"draft");
    assert.equal(queue.current,null);
    await send(`/api/libraries/${a}/questions/${initial[1].question_id}`,"PATCH",{text:"已改动"});
    await send(`/api/batches/${batch}/start`,"POST");
    await until(() => data.batchRows()[0].control_state === "completed");
    const result = (await send(`/api/export/results.json?batchId=${batch}`)).json();
    assert.equal(result.schemaVersion,5);
    assert.deepEqual(Object.keys(result).sort(),["records","schemaVersion"]);
    const row=result.records[1];
    assert.deepEqual(row,{
      dataType:"常规监测W1D1",questionSetType:"核心问题",
      startedAt:data.getResult(initial[1].id)?.startedAt,finishedAt:data.getResult(initial[1].id)?.finishedAt,
      platform:"豆包",question:"同一个问题",answer:"正文",
      searchUrls:["https://example.org/search"],
      citationUrls:["https://example.org/story","https://example.org/second-reference"],
      conversationUrl:"https://www.doubao.com/chat/test",
    });
    const response = await send(`/api/export/results.xlsx?batchId=${batch}`);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(response.rawPayload as unknown as ExcelJS.Buffer);
    assert.deepEqual(book.worksheets.map(sheet=>sheet.name),["回答"]);
    const answers = book.getWorksheet("回答")!;
    assert.deepEqual((answers.getRow(1).values as string[]).slice(1),[
      "数据类型","问题集属性","开始时间","结束时间","AI 平台","问题","正文","搜索 URL","正文引用 URL","会话链接",
    ]);
    assert.deepEqual((answers.getRow(3).values as string[]).slice(1),[
      row.dataType,row.questionSetType,row.startedAt,row.finishedAt,row.platform,row.question,row.answer,
      row.searchUrls.join("\n"),row.citationUrls.join("\n"),row.conversationUrl,
    ]);
    await send(`/api/libraries/${a}`,"DELETE");
    assert.equal(data.results(batch).length,2);
    await send("/api/batches/delete","POST",{ids:[batch]});
    assert.equal(data.results(batch).length,0);
    assert.equal((await send("/api/baseline")).statusCode,404);
  } finally {
    await queue.stop();
    await app.close();
    data.close();
  }
});
test("schedule records missed slots, does not start drafts, and replays exactly once",async () => {
  const {data,libraries,queue} = setup();
  try {
    const a=libraries.save("A"),b=libraries.save("B");
    for (const id of [a,b]) {
      libraries.import(id,"一题");
      queue.rules.save({name:"规则 "+id,enabled:true,total:4,config:{mode:"weekly",weekdays:[0,1,2,3,4,5,6],times:["09:00","14:00"],
        dataType:"常规监测W1D1",libraries:[{libraryId:id,questionSetType:"核心问题",runs:1}]}},undefined,Date.parse("2026-11-29T00:00:00Z"));
    }
    const draft=queue.create(a);
    queue.tick(Date.parse("2026-11-29T05:59:58Z"));
    assert.equal(queue.missed().length,2);
    assert.equal(data.batchRows().length,1);
    queue.tick(Date.parse("2026-11-29T06:00:02Z"));
    assert.equal(data.batchRows().length,3);
    await until(()=>data.batchRows().filter(r=>r.control_state==="completed").length===2);
    assert.equal(data.batchRows().find(r=>r.id===draft)?.control_state,"draft");
    const slot=queue.missed()[0];
    assert.deepEqual(queue.replay([slot.id]).batches,queue.replay([slot.id]).batches);
    assert.equal(data.batchRows().length,4);
    queue.tick(Date.parse("2026-11-30T06:00:02Z"));
    assert.equal(queue.missed().length,6);
  } finally {
    await queue.stop();
    data.close();
  }
});
test("source failure gets three retries, pauses for login and repairs the original task",async () => {
  let count=0,verificationWindows=0,repair=false;
  const restore=async () => {
    if (repair) return capture("待补正文");
    count++;
    return capture("待补正文","failed");
  };
  const {data,libraries,queue,collector}=setup(async ()=>{
    count++;
    if (count===1) throw new CollectorError("需要验证","verification");
    return capture("待补正文","failed");
  },restore);
  collector.login=async ()=>{
    assert.equal(data.batchRows()[0].control_state,"waiting");
    verificationWindows++;
    return "ready";
  };
  try {
    const l=libraries.save("A"); libraries.import(l,"一题\n二题");
    const b=queue.create(l);
    await queue.action(b,"start");
    await until(()=>data.batchRows()[0].control_state==="waiting");
    const first=data.taskRows(b).at(-1)!;
    assert.equal(first.automatic_retries,0);
    assert.equal(verificationWindows,1);
    await queue.action(b,"resume");
    await until(()=>data.batchRows()[0].control_state==="completed");
    assert.equal(data.task(first.id)?.status,"partial");
    assert.equal(data.task(first.id)?.automatic_retries,3);
    assert.equal(count,9);
    repair=true;
    assert.equal(await queue.repair(),2);
    await until(()=>data.batchRows()[0].control_state==="completed");
    assert.equal(data.taskRows(b).length,2);
    assert.equal(data.getResult(first.id)?.answer,"待补正文");
    assert.ok(data.getResult(first.id)?.recapturedAt);
  } finally {
    await queue.stop();
    data.close();
  }
});
test("logout suspends the original batch without opening a window or using a retry",async () => {
  let tries=0, opened=0, ready=false;
  const {data,libraries,queue,collector}=setup(async()=>{
    if (++tries===1) throw new CollectorError("登录已失效","login",true);
    return capture();
  });
  collector.login=async()=>{ opened++; ready=true; return "ready"; };
  const queueCollector: typeof queue.collector = queue.collector;
  queueCollector.check=async()=>ready ? "ready" : "login";
  try {
    const library=libraries.save("登录恢复");
    libraries.import(library,"第一题\n第二题");
    const batch=queue.create(library);
    await queue.action(batch,"start");
    await until(()=>data.batchRows()[0].control_state==="waiting");
    const first=data.taskRows(batch).at(-1)!;
    assert.equal(first.status,"waiting_login");
    assert.equal(first.automatic_retries,0);
    assert.equal(opened,0);
    await assert.rejects(queue.action(batch,"resume"),/请先.*登录/);
    await queue.browserAction("login");
    await queue.action(batch,"resume");
    await until(()=>data.batchRows()[0].control_state==="completed");
    assert.equal(tries,3);
    assert.ok(data.taskRows(batch).every(task=>task.status==="succeeded"));
  } finally {
    await queue.stop();
    data.close();
  }
});
test("repair saves newly confirmed text when the original sources still need review", async () => {
  let sent = 0;
  const {data,libraries,queue}=setup(async()=>{ sent++; return capture(); },
    async()=>capture("确认完成的正文","failed"));
  try {
    const library=libraries.save("恢复正文");
    libraries.import(library,"原问题\n另外的问题");
    const batch=queue.create(library);
    data.run("UPDATE batches SET control_state='completed', finished_at=? WHERE id=?",new Date().toISOString(),batch);
    const [other, original]=data.taskRows(batch);
    data.patchTask(other.id,{status:"failed"});
    data.patchTask(original.id,{status:"partial",phase:"submitted",answer:"之前保存的未确认正文",
      conversation_url:"https://www.doubao.com/chat/test"});
    assert.equal(await queue.repair([original.id]),1);
    await until(()=>data.batchRows()[0].control_state==="completed");
    const task=data.task(original.id)!;
    assert.equal(task.phase,"completed");
    assert.equal(task.status,"partial");
    assert.equal(task.answer,"确认完成的正文");
    assert.equal(task.source_status,"failed");
    assert.equal(sent,0);
    assert.equal(data.task(other.id)?.status,"failed");
  } finally {
    await queue.stop();
    data.close();
  }
});
test("deleting an active task fences a late capture and leaves the next task runnable",async () => {
  let settle: (capture: Capture) => void = () => {};
  let n=0;
  const {data,libraries,queue}=setup(async () => ++n===1
    ? new Promise<Capture>(resolve=>{settle=resolve;}) : capture());
  try {
    const l=libraries.save("A"); libraries.import(l,"一题\n二题");
    const b=queue.create(l);
    const first=data.taskRows(b).at(-1)!;
    await queue.action(b,"start");
    await until(()=>queue.current?.id===first.id);
    const next=queue.create(l);
    await queue.action(next,"start");
    await queue.removeExecutions([b]);
    settle(capture("迟到结果"));
    await until(()=>data.batchRows()[0].control_state==="completed");
    assert.equal(data.getResult(first.id),undefined);
    assert.equal(data.results(b).length,0);
    assert.equal(data.results(next).length,2);
    assert.equal(data.attempts(first.id).length,0);
  } finally {
    await queue.stop();
    data.close();
  }
});

test("v6 migration archives other platforms and retains paused Doubao snapshots", async () => {
  const {Store}=await import("../server/store.js");
  const {mkdtempSync,rmSync,readdirSync}=await import("node:fs");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const folder=mkdtempSync(join(tmpdir(),"seegeo-v7-"));
  const path=join(folder,"seegeo.sqlite");
  const old=new Store(path);
  old.importQuestions([{text:"有分组",group_name:"A"},{text:"无分组"}]);
  const batch=old.createBatch("manual");
  const task=old.tasks({batchId:batch,platform:"doubao"})[0];
  old.completeTask(task.id,capture());
  old.close();
  const data=new Data(path);
  try {
    assert.equal(data.one<{user_version:number}>("PRAGMA user_version")?.user_version,10);
    assert.deepEqual(new Libraries(data).all().map(l=>l.name).sort(),["A","默认问题库"]);
    assert.ok(readdirSync(join(folder,"backups")).some(name=>name.startsWith("before-v7")));
    assert.equal(data.batchRows()[0].control_state,"paused");
    assert.equal(data.taskRows(batch).length,2);
    assert.equal(data.tasks({batchId:batch}).length,6);
    assert.equal(data.getResult(task.id)?.answer,"正文");
  } finally {
    data.close();
    rmSync(folder,{recursive:true,force:true});
  }
});

test("版本按库独立编号，保留整库题序、启停和原批次选题", () => {
  const {data,libraries,queue}=setup();
  try {
    const a=libraries.save("A"), b=libraries.save("B");
    libraries.import(a,"第一题\n第二题");
    libraries.import(b,"第一题");
    const [first,second]=libraries.list(a);
    const one=queue.create(a,[second.id]);
    const same=queue.create(a);
    const other=queue.create(b);
    libraries.move(a,second.id,-1);
    libraries.edit(a,first.id,{enabled:false});
    const next=queue.create(a);
    const batches=data.batchRows();
    assert.deepEqual([one,same,other,next].map(id=>batches.find(x=>x.id===id)?.library_version),[1,1,1,2]);
    assert.deepEqual(data.batchQuestionIds(one),[second.id]);
    const [v2,v1]=data.versions(a);
    libraries.clear(a,true);
    assert.deepEqual(data.version(v1.id)?.questions.map(q=>[q.text,q.enabled]),[["第一题",true],["第二题",true]]);
    assert.deepEqual(data.version(v2.id)?.questions.map(q=>[q.text,q.enabled]),[["第二题",true],["第一题",false]]);
  } finally { data.close(); }
});

test("补采保留原环境，采纳新回答才替换，精简导出不包含环境字段", async () => {
  const {exportScope}=await import("../server/data.js");
  const environment = (ip: string): NonNullable<Capture["environment"]> => ({
    observedAt:"2026-11-29T00:00:00Z",timeZone:"Asia/Shanghai",client:"豆包网页版",
    seegeoVersion:"0.5.1",os:{name:"macOS",version:"26"},
    browser:"Chrome/130",modelName:null,modelVersion:null,modelStatus:"undisclosed",answerMode:"快速",
    network:{status:"recorded",ip,city:"测试城市"},
  });
  const initialIp="192.0.2.1", newIp="192.0.2.2";
  let replace=false, finish=false;
  const {data,libraries,queue}=setup(async () => ({
    ...capture(replace ? "新正文" : "原正文",replace ? "extracted" : "failed"),
    environment:environment(replace ? newIp : initialIp),
  }),async () => {
    if (replace) throw new Error("原会话打不开");
    return { ...capture("原正文",finish ? "extracted" : "failed"),environment:environment(newIp) };
  });
  try {
    const a=libraries.save("A");
    libraries.import(a,"第一题");
    const batch=queue.create(a);
    await queue.action(batch,"start");
    await until(()=>data.batchRows()[0].control_state==="completed");
    const task=data.taskRows(batch)[0];
    const original=data.getResult(task.id)!;
    finish=true;
    await queue.repair();
    await until(()=>data.batchRows()[0].control_state==="completed");
    assert.equal(data.getResult(task.id)?.recaptureMethod,"original_conversation");
    assert.equal(data.getResult(task.id)?.environment?.network.ip,initialIp);
    assert.equal(data.getResult(task.id)?.startedAt,original.startedAt);
    assert.equal(Object.hasOwn(exportScope(data,batch)[0],"environment"),false);
    data.patchTask(task.id,{status:"partial"});
    replace=true;
    await queue.repair();
    await until(()=>data.batchRows()[0].control_state==="completed");
    const updated=data.getResult(task.id)!;
    assert.equal(updated.answer,"新正文");
    assert.equal(updated.recaptureMethod,"new_answer");
    assert.equal(updated.environment?.network.ip,newIp);
    assert.equal(updated.questionSetVersionId,original.questionSetVersionId);
  } finally {
    await queue.stop();
    data.close();
  }
});

test("66 条多库采集独立保存，两个导出格式按题读取任务的问题集属性",async()=>{
  const {data,libraries,queue}=setup();
  const app=await appFor(data,libraries,queue,4317,false);
  const host="localhost:4317";
  try {
    const core=libraries.save("核心库"), extra=libraries.save("非核心库");
    for (const [lib,total] of [[core,12],[extra,30]]) libraries.import(lib,Array.from({length:total},(_,i)=>"第 "+i+" 题").join("\n"));
    const id=queue.createExecution({dataType:"验收测试",libraries:[
      {libraryId:core,questionSetType:"核心问题",runs:3},{libraryId:extra,questionSetType:"非核心问题",runs:1},
    ]});
    assert.equal(data.taskRows(id).length,66);
    assert.deepEqual(data.taskRows(id).filter(t=>t.question_text==="第 0 题").map(t=>t.run_number).sort(),[1,1,2,3]);
    await queue.action(id,"start");
    await until(()=>data.batchRows()[0].control_state==="completed");
    const json=(await app.inject({url:`/api/export/results.json?batchId=${id}`,headers:{host}})).json();
    assert.equal(json.records.filter((r:{questionSetType:string})=>r.questionSetType==="核心问题").length,36);
    assert.equal(json.records.filter((r:{questionSetType:string})=>r.questionSetType==="非核心问题").length,30);
    const xlsx=await app.inject({url:`/api/export/results.xlsx?batchId=${id}`,headers:{host}});
    const book=new ExcelJS.Workbook();
    await book.xlsx.load(xlsx.rawPayload as unknown as ExcelJS.Buffer);
    const sheet=book.getWorksheet("回答")!;
    assert.equal(sheet.rowCount,67);
    for (const [index,row] of json.records.entries()) assert.equal(sheet.getRow(index+2).getCell(2).text,row.questionSetType);
    const legacy=queue.create(core);
    data.completeTask(data.taskRows(legacy)[0].id,capture());
    assert.equal((await app.inject({url:"/api/export/results.json",headers:{host}})).statusCode,409);
    assert.equal((await app.inject({url:`/api/export/results.xlsx?batchId=${legacy}`,headers:{host}})).statusCode,409);
  } finally {
    await queue.stop();
    await app.close();
    data.close();
  }
});

test("固定排期的同日标签、暂停及改期计数，部分与全部问题集不可用",async()=>{
  const {data,libraries,queue}=setup();
  const when=(value:string)=>Date.parse(value+"+08:00");
  const start=when("2026-11-29T08:59:59");
  try {
    const core=libraries.save("核心"), extra=libraries.save("非核心");
    for (const libraryId of [core,extra]) libraries.import(libraryId,"一题");
    const config={mode:"dates" as const,dataType:"常规监测W1D7",
      dates:["2026-11-29T09:00:00+08:00","2026-11-29T09:01:00+08:00","2026-11-29T09:02:00+08:00"],
      libraries:[{libraryId:core,questionSetType:"核心问题" as const,runs:1},{libraryId:extra,questionSetType:"非核心问题" as const,runs:1}]};
    const id=queue.rules.save({name:"分类",enabled:true,total:null,config},undefined,start);
    queue.tick(start);
    queue.tick(start+2000);
    await until(()=>data.batchRows()[0].control_state==="completed");
    libraries.clear(extra,true);
    queue.tick(when("2026-11-29T09:00:59"));
    assert.equal(queue.rules.list()[0].used,1);
    queue.tick(when("2026-11-29T09:01:01"));
    const second=data.batchRows()[0];
    assert.equal(second.data_type,"常规监测W1D7");
    assert.equal(second.libraries[1].reason,"问题集已删除");
    await until(()=>data.batchRows()[0].control_state==="completed");
    queue.rules.enable(id,false,when("2026-11-29T09:01:03"));
    queue.tick(when("2026-11-29T09:02:01"));
    assert.equal(queue.rules.list()[0].used,2);
    queue.rules.save({name:"分类",enabled:true,total:null,config:{...config,dates:["2026-11-30T09:00:00+08:00"]}},id,when("2026-11-29T09:02:01"));
    assert.equal(queue.rules.list()[0].total,3);
    libraries.clear(core,false);
    queue.tick(when("2026-11-30T08:59:59"));
    queue.tick(when("2026-11-30T09:00:01"));
    assert.equal(data.batchRows()[0].control_state,"not_run");
    assert.equal(data.batchRows()[0].data_type,"常规监测W2D1");
    assert.equal(queue.rules.list()[0].used,3);
    const notRun=data.batchRows()[0].id;
    await queue.removeExecutions([notRun]);
    assert.equal(queue.rules.list()[0].used,3);
    assert.equal(data.batchRows().some(b=>b.id===notRun),false);
  } finally { await queue.stop(); data.close(); }
});

test("analysis settings stay private and jobs export the selected scope",async()=>{
  const {data,libraries,queue}=setup();
  const folder=await mkdtemp(join(tmpdir(),"seegeo-analysis-test-"));
  let complete!:()=>void;
  let barrier = new Promise<void>(resolve=>{ complete=resolve; });
  let ready=false;
  const inputs: Array<{records:Array<{answer:string;questionSetType:string;currentQuestionSetType:string}>}> = [];
  const analysis=new AnalysisExport(folder,{
    ready:()=>ready,
    run:async (input,output,_cache,credentials,_brand,signal,progress)=>{
      assert.equal(credentials.deepseekKey,"test-deepseek");
      inputs.push(JSON.parse(await readFile(input,"utf8")));
      const total = inputs.at(-1)!.records.length;
      progress({phase:"analyzing",completed:1,total});
      await Promise.race([barrier,new Promise<void>((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}))]);
      progress({phase:"writing",completed:total,total});
      const book=new ExcelJS.Workbook();
      book.addWorksheet("总览").addRow(["回答数",inputs.at(-1)!.records.length]);
      await book.xlsx.writeFile(output);
    },
  });
  const app=await appFor(data,libraries,queue,4317,false,analysis);
  const host="localhost:4317";
  const token=(await app.inject({url:"/api/state",headers:{host}})).json().token;
  const send=(path:string,method:"POST"|"GET"|"PUT"="GET",payload?:object)=>
    app.inject({url:"/api/export/"+path,method,headers:{host,"x-seegeo-token":token},payload});
  async function result(jobId:string) {
    let status;
    for (let i=0; i<100; i++) {
      status=(await send("analysis-jobs/"+jobId)).json().status;
      if (status!=="running") return status;
      await delay(10);
    }
    return status;
  }
  try {
    const libraryId=libraries.save("导出范围");
    libraries.import(libraryId,"一题");
    const create=()=>queue.createExecution({dataType:"基线诊断",libraries:[{libraryId,questionSetType:"核心问题",runs:1}]});
    const first=create(),second=create();
    data.run("UPDATE libraries SET question_set_type=? WHERE id=?","非核心问题",libraryId);
    const long="😀".repeat(17000);
    data.completeTask(data.taskRows(first)[0].id,capture(long));
    data.completeTask(data.taskRows(second)[0].id,capture("第二个任务"));
    const job={targetBrand:"示例品牌",aliases:["别名"]};
    assert.equal((await send("analysis-jobs","POST",job)).statusCode,503);
    ready=true;
    assert.equal((await send("analysis-jobs","POST",job)).statusCode,400);
    const credentials={deepseekKey:"test-deepseek",dashscopeKey:"test-bailian",
      endpoint:"https://test.maas.aliyuncs.com/compatible-mode/v1/systemone"};
    assert.equal((await send("analysis-settings","PUT",{...credentials,endpoint:"https://example.org"})).statusCode,400);
    const saved=await send("analysis-settings","PUT",credentials);
    assert.equal(saved.json().configured,true);
    assert.doesNotMatch(saved.body,/test-deepseek|test-bailian/);
    assert.equal((await stat(join(folder,"settings.json"))).mode & 0o777,0o600);
    assert.equal((await send("analysis-jobs","POST",{...job,batchId:9000})).statusCode,400);
    const selected=await send("analysis-jobs","POST",{...job,batchId:first});
    assert.equal(selected.statusCode,202);
    const id=selected.json().id;
    assert.deepEqual(selected.json().progress,{phase:"analyzing",completed:0,total:1});
    await until(()=>inputs.length===1);
    assert.deepEqual((await send("analysis-jobs/"+id)).json().progress,{phase:"analyzing",completed:1,total:1});
    assert.equal("answerId" in inputs[0].records[0],true);
    assert.equal(inputs[0].records[0].questionSetType,"核心问题");
    assert.equal(inputs[0].records[0].currentQuestionSetType,"非核心问题");
    assert.equal("currentQuestionSetType" in (await send("results.json?batchId="+first)).json().records[0],false);
    assert.equal((await send("analysis-jobs","POST",job)).statusCode,409);
    assert.equal((await send(`analysis-jobs/${id}/file`)).statusCode,409);
    complete();
    assert.equal(await result(id),"ready");
    assert.deepEqual((await send("analysis-jobs/"+id)).json().progress,{phase:"writing",completed:1,total:1});
    assert.deepEqual(inputs[0].records.map(r=>r.answer),[long]);
    const response=await send(`analysis-jobs/${id}/file`);
    assert.equal(response.statusCode,200);
    assert.match(response.headers["content-disposition"] as string,/seegeo-results-analysis\.xlsx/);
    const book=new ExcelJS.Workbook();
    await book.xlsx.load(response.rawPayload as unknown as ExcelJS.Buffer);
    assert.equal(book.getWorksheet("总览")!.getCell("B1").value,1);
    barrier=Promise.resolve();
    const all=(await send("analysis-jobs","POST",job)).json().id;
    assert.equal(await result(all),"ready");
    assert.deepEqual(new Set(inputs[1].records.map(r=>r.answer)),new Set([long,"第二个任务"]));
    const multiple=(await send("analysis-jobs","POST",{...job,ids:[second,second]})).json().id;
    assert.equal(await result(multiple),"ready");
    assert.deepEqual(inputs[2].records.map(r=>r.answer),["第二个任务"]);
    assert.equal((await send("analysis-jobs","POST",{...job,ids:[second],batchId:first})).statusCode,400);
    const settings=(await send("analysis-settings")).json();
    assert.equal(settings.targetBrand,job.targetBrand);
    assert.deepEqual(settings.aliases,job.aliases);
    const legacy=queue.create(libraryId);
    data.completeTask(data.taskRows(legacy)[0].id,capture());
    assert.equal((await send("analysis-jobs","POST",job)).statusCode,409);
  } finally {
    complete();
    await app.close();
    await queue.stop();
    data.close();
    await rm(folder,{recursive:true,force:true});
  }
});

test("批量导出按任务排序，保留重复采集并校验所选历史任务",async()=>{
  const {data,libraries,queue}=setup();
  const app=await appFor(data,libraries,queue,4317,false);
  const host="127.0.0.1:4317";
  const {token}= (await app.inject({url:"/api/state",headers:{host}})).json();
  const post=(url:string,selected:number[])=>app.inject({url,method:"POST",headers:{host,"x-seegeo-token":token},payload:{ids:selected}});
  try {
    const libraryId=libraries.save("A");
    libraries.import(libraryId,"同一道题");
    const create=(prefix:string,questionSetType:"核心问题"|"非核心问题",runs=1)=>{
      const batch=queue.createExecution({dataType:"验收测试",libraries:[{libraryId,questionSetType,runs}]});
      for (const [index,row] of data.taskRows(batch).entries()) {
        const result=capture(prefix+index);
        result.sources.push({...result.sources[0],kind:"search",url:"https://example.org/search"});
        data.completeTask(row.id,result);
      }
      return batch;
    };
    const first=create("一","核心问题",2);
    const excluded=queue.create(libraryId);
    data.completeTask(data.taskRows(excluded)[0].id,capture("未选"));
    const last=create("三","非核心问题");
    const selection=[first,last,first];
    const scope=(await post("/api/results/selection",selection)).json();
    assert.deepEqual(scope.records.map((row:{batchId:number})=>row.batchId),[last,first,first]);
    assert.deepEqual(scope.missing,[]);
    const json=(await post("/api/export/results.json",selection)).json();
    assert.equal(json.schemaVersion,5);
    assert.deepEqual(json.records.map((row:{answer:string})=>row.answer),["三0","一0","一1"]);
    assert.deepEqual(json.records.map((row:{questionSetType:string})=>row.questionSetType),["非核心问题","核心问题","核心问题"]);
    assert.equal((await post("/api/export/results.json",[first,excluded])).statusCode,409);
    assert.equal((await post("/api/export/results.xlsx",[])).statusCode,400);
    const file=await post("/api/export/results.xlsx",selection);
    const book=new ExcelJS.Workbook();
    await book.xlsx.load(file.rawPayload as unknown as ExcelJS.Buffer);
    assert.deepEqual(book.worksheets.map(sheet=>sheet.name),["回答"]);
    for (const [index,record] of json.records.entries()) {
      const row=book.worksheets[0].getRow(index+2);
      assert.deepEqual([2,7,8,9].map(column=>row.getCell(column).text),
        [record.questionSetType,record.answer,record.searchUrls.join("\n"),record.citationUrls.join("\n")]);
    }
    await queue.removeExecutions([last]);
    assert.deepEqual((await post("/api/results/selection",selection)).json().unavailableIds,[last]);
    const unavailable=await post("/api/export/results.xlsx",selection);
    assert.equal(unavailable.statusCode,409);
    assert.match(unavailable.json().error,new RegExp("#"+last));
    assert.equal((await app.inject({url:`/api/export/results.json?batchId=${first}`,headers:{host}})).json().records.length,2);
    assert.equal((await app.inject({url:"/api/export/results.json",headers:{host}})).statusCode,409);
  } finally {
    await queue.stop();
    await app.close();
    data.close();
  }
});

test("publication links group by registrable domain and flow into the private analysis input", async () => {
  const {data,libraries,queue}=setup();
  const folder=await mkdtemp(join(tmpdir(),"seegeo-publication-"));
  let input: {publicationLinks:string[]} | undefined;
  const analysis=new AnalysisExport(folder,{ready:()=>true,run:async source=>{
    input=JSON.parse(await readFile(source,"utf8"));
  }});
  const app=await appFor(data,libraries,queue,4317,false,analysis);
  const host="127.0.0.1:4317";
  const {token}=(await app.inject({url:"/api/state",headers:{host}})).json();
  const send=(path:string, method:"POST"|"GET"|"PATCH"|"PUT"|"DELETE"="GET",payload?:object)=>
    app.inject({url:"/api/"+path,method,headers:{host,"x-seegeo-token":token},payload});
  try {
    const created=await send("publication-links","POST",{url:"https://news.example.co.uk/Article?q=1"});
    assert.equal(created.statusCode,200);
    const {id}=created.json();
    assert.deepEqual((await send("publication-links")).json(),[{id,url:"https://news.example.co.uk/Article?q=1",domain:"example.co.uk"}]);
    assert.equal((await send("publication-links","POST",{url:"https://news.example.co.uk/Article?q=1"})).statusCode,400);
    assert.equal((await send(`publication-links/${id}`,"PATCH",{url:"https://www.example.org/story"})).statusCode,200);
    const library=libraries.save("投放验证");
    libraries.import(library,"一题");
    const batch=queue.create(library);
    const row=data.taskRows(batch)[0];
    data.completeTask(row.id,capture());
    data.run("UPDATE batches SET data_type='基线诊断', control_state='completed', finished_at=? WHERE id=?",new Date().toISOString(),batch);
    data.run("UPDATE task_libraries SET question_set_type='核心问题' WHERE batch_id=?",batch);
    await send("export/analysis-settings","PUT",{deepseekKey:"fake",dashscopeKey:"fake",endpoint:"https://test.maas.aliyuncs.com/compatible-mode/v1/systemone"});
    const job=await send("export/analysis-jobs","POST",{batchId:batch,targetBrand:"品牌",aliases:[]});
    assert.equal(job.statusCode,202,job.body);
    await until(()=>input!==undefined);
    assert.deepEqual(input?.publicationLinks,["https://www.example.org/story"]);
    assert.equal((await send(`publication-links/${id}`,"DELETE")).statusCode,200);
    assert.deepEqual((await send("publication-links")).json(),[]);
  } finally {
    await app.close();
    await queue.stop();
    data.close();
    await rm(folder,{recursive:true,force:true});
  }
});
