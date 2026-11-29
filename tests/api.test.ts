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
  const send = (url:string,method:"GET"|"POST"|"PATCH"|"DELETE" = "GET",payload?:object) =>
    app.inject({url,method,headers:{host,"x-seegeo-token":token},payload});
  try {
    assert.equal((await app.inject({url:"/api/libraries",method:"POST",headers:{host},payload:{name:"A"}})).statusCode,403);
    assert.equal((await app.inject({url:"/api/libraries",method:"POST",headers:{host,origin:"https://example.org","x-seegeo-token":token},payload:{name:"A"}})).statusCode,403);
    const a = (await send("/api/libraries","POST",{name:"A"})).json().id;
    const b = (await send("/api/libraries","POST",{name:"B"})).json().id;
    assert.deepEqual((await send(`/api/libraries/${a}/questions`,"POST",{text:"同一个问题\n\n同一个问题\n第二题"})).json(),{added:2,skipped:1});
    assert.deepEqual((await send(`/api/libraries/${b}/questions`,"POST",{text:"同一个问题"})).json(),{added:1,skipped:0});
    const batch = (await send("/api/batches","POST",{libraryId:a})).json().id;
    const initial = data.taskRows(batch);
    assert.equal(initial.length,2);
    assert.equal(data.batchRows()[0].control_state,"draft");
    assert.equal(queue.current,null);
    await send(`/api/libraries/${a}/questions/${initial[1].question_id}`,"PATCH",{text:"已改动"});
    await send(`/api/batches/${batch}/start`,"POST");
    await until(() => data.batchRows()[0].control_state === "completed");
    const result = (await send(`/api/export/results.json?batchId=${batch}`)).json();
    assert.equal(result.schemaVersion,4);
    assert.equal(result.records[1].question,"同一个问题");
    assert.equal(result.records[1].questionSetVersion,1);
    assert.deepEqual(result.questionSets[0].questions.map((q: {text:string})=>q.text),["同一个问题","第二题"]);
    assert.deepEqual(result.batches[0].selectedQuestionIds,initial.map(q=>q.question_id).reverse());
    assert.deepEqual(result.records[1].sources.map((s: {kind:string;url:string}) => [s.kind,s.url]),[
      ["citation","https://example.org/story"], ["search","https://example.org/search"],
      ["citation","https://example.org/second-reference"],
    ]);
    assert.equal(result.records[1].citations[0].url,"https://example.org/story");
    assert.equal(result.records[1].searchSources[0].url,"https://example.org/search");
    const response = await send(`/api/export/results.xlsx?batchId=${batch}`);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(response.rawPayload as unknown as ExcelJS.Buffer);
    const versions = book.getWorksheet("问题集版本")!;
    assert.equal(versions.getRow(2).getCell(9).text,"同一个问题");
    assert.equal(versions.getRow(2).getCell(11).value,true);
    const answers = book.getWorksheet("回答")!;
    assert.equal(answers.getRow(1).getCell(8).text,"正文引用 URL");
    assert.equal(answers.getRow(3).getCell(8).text,"https://example.org/story\nhttps://example.org/second-reference");
    assert.equal(answers.getRow(3).getCell(9).text,"https://example.org/search");
    const sources = book.getWorksheet("信源")!;
    assert.deepEqual([5,6,7].map(i => [sources.getRow(i).getCell(1).value,sources.getRow(i).getCell(7).text]),[
      [result.records[1].taskId,"https://example.org/search"],
      [result.records[1].taskId,"https://example.org/story"],
      [result.records[1].taskId,"https://example.org/second-reference"],
    ]);
    await send(`/api/libraries/${a}`,"DELETE");
    assert.equal(data.results(batch).length,2);
    await send("/api/tasks/delete","POST",{ids:[initial[0].id]});
    assert.equal(data.results(batch).length,1);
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
      libraries.schedule(id,{enabled:true,weekdays:[0,1,2,3,4,5,6],times:["09:00","14:00"]},Date.parse("2026-11-29T00:00:00Z"));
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
  let count=0,repair=false;
  const restore=async () => {
    if (repair) return capture("待补正文");
    count++;
    return capture("待补正文","failed");
  };
  const {data,libraries,queue}=setup(async ()=>{
    count++;
    if (count===1) throw new CollectorError("需要验证","verification");
    return capture("待补正文","failed");
  },restore);
  try {
    const l=libraries.save("A"); libraries.import(l,"一题\n二题");
    const b=queue.create(l);
    await queue.action(b,"start");
    await until(()=>data.batchRows()[0].control_state==="waiting");
    const first=data.taskRows(b).at(-1)!;
    assert.equal(first.automatic_retries,0);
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
    await queue.remove([first.id]);
    settle(capture("迟到结果"));
    await until(()=>data.batchRows()[0].control_state==="completed");
    assert.equal(data.getResult(first.id),undefined);
    assert.equal(data.results(b).length,1);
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
    assert.equal(data.one<{user_version:number}>("PRAGMA user_version")?.user_version,8);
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

test("补采保留原环境，采纳新回答才替换，导出默认隐藏完整 IP", async () => {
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
    assert.equal(exportScope(data,batch).records[0].environment?.network.ip,undefined);
    assert.equal(exportScope(data,batch,true).records[0].environment?.network.ip,initialIp);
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
