import { getDomain } from "tldts";
import { publicationLinks } from "./round-service.js";
import Fastify, { type FastifyReply } from "fastify";
import serve from "@fastify/static";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { z, ZodError } from "zod";
import { AnalysisExport, analysisFilename } from "./analysis-export.js";
import { type Data, exportScope, analysisScope, workbook } from "./data.js";
import { type Libraries } from "./libraries.js";
import { type Queue } from "./queue.js";

import { networkProvider, networkSetting } from "./environment.js";

const id = z.coerce.number().int().positive();
const ids = z.array(z.number().int().positive()).min(1);
function publicationDomain(url: string) {
  try {
    const host = new URL(url).hostname.replace(/\.$/, "");
    return getDomain(host) ?? host;
  } catch { return "未识别域名"; }
}
const publishedUrl = z.object({url: z.string().trim().max(16000).refine(value => {
  try { return /^https?:\/\//.test(value) && !/\s/.test(value) && !!new URL(value).hostname; }
  catch { return false; }
}, "请输入完整的 HTTP 或 HTTPS 链接")});
const name = z.string().trim().min(1).max(100);
const questionSetType = z.enum(["核心问题","非核心问题"]).nullable();
const dataType = z.string().regex(/^(?:基线诊断|验收测试|常规监测W[1-9]\d{0,8}D[1-7])$/u,
  "数据类型应为基线诊断、验收测试或常规监测周期，例如常规监测W1D1").nullable();
const questionText = z.string().trim().min(1).max(20000);

const selections = z.array(z.object({
  libraryId:id, questionSetType:questionSetType.unwrap(), runs:z.number().int().min(1).max(1000),
  questionIds:ids.optional(),
})).min(1).refine(items=>new Set(items.map(item=>item.libraryId)).size===items.length,"问题集不能重复");
const setup = z.object({dataType:dataType.unwrap(),libraries:selections});
const schedule = z.discriminatedUnion("mode",[
  setup.extend({mode:z.literal("dates"),dates:z.array(z.iso.datetime({offset:true})).min(1)
    .transform(dates=>[...new Set(dates.map(date=>new Date(date).toISOString()))].sort())}),
  setup.extend({mode:z.literal("weekly"),weekdays:z.array(z.number().int().min(0).max(6)).min(1).max(7),
    times:z.array(z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)).min(1).max(1440)}),
]);
const ruleInput = z.object({name,enabled:z.boolean(),total:z.number().int().positive().safe().nullable(),config:schedule});
const labelInput = z.object({dataType:dataType.unwrap(),libraries:z.array(z.object({id,questionSetType:questionSetType.unwrap()})).min(1)});

export async function appFor(data: Data, libraries: Libraries, queue: Queue, port: number, assets = true, analysis = new AnalysisExport()) {
  const app = Fastify({ bodyLimit: 4 * 1024 * 1024 });
  const token = randomBytes(24).toString("hex");
  const hosts = new Set([`127.0.0.1:${port}`,`localhost:${port}`]);
  app.addHook("onRequest",async (req,reply) => {
    if (!hosts.has(req.headers.host ?? "")) return reply.code(403).send({error:"仅允许本机访问"});
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origins = [...hosts].map(host => "http://" + host).concat(["http://localhost:5173","http://127.0.0.1:5173"]);
      if (req.headers.origin && !origins.includes(req.headers.origin)) return reply.code(403).send({error:"请求来源不受信任"});
      if (req.headers["x-seegeo-token"] !== token) return reply.code(403).send({error:"请刷新面板后重试"});
    }
    reply.header("X-Content-Type-Options","nosniff").header("Referrer-Policy","no-referrer");
  });
  app.setErrorHandler((error,req,reply) => {
    const e = error as Error & { statusCode?: number };
    if (!e.statusCode && !(e instanceof ZodError)) req.log.debug(e);
    return reply.code(e instanceof ZodError ? 400 : e.statusCode ?? (e.message.includes("不存在") ? 404 : 400))
      .send({error:e instanceof ZodError ? e.issues.map(x => x.message).join("；") : e.message});
  });
  const params = z.object({id});
  const scoped = z.object({id,qid:id});
  const batchQuery = z.object({batchId:id.optional()});
  app.get("/api/state",() => ({token,current:queue.current?.id ?? null, doubao:queue.collector.state}));
  app.get("/api/libraries",() => libraries.all());
  app.post("/api/libraries",req => ({ id:libraries.save(z.object({name}).parse(req.body).name) }));
  app.patch("/api/libraries/:id",req => ({ id:libraries.save(z.object({name}).parse(req.body).name,params.parse(req.params).id) }));
  app.delete("/api/libraries/:id",req => { libraries.clear(params.parse(req.params).id,true); return {ok:true}; });
  app.delete("/api/libraries/:id/questions",req => { libraries.clear(params.parse(req.params).id,false); return {ok:true}; });
  app.get("/api/libraries/:id/versions",req => data.versions(params.parse(req.params).id));
  app.get("/api/library-versions/:id",(req,reply) => {
    const version = data.version(params.parse(req.params).id);
    if (!version) return reply.code(404).send({error:"问题集版本不存在"});
    const previous = data.versions(version.libraryId).find(v => v.version === version.version - 1);
    const {batchId} = batchQuery.parse(req.query);
    const membership = batchId === undefined ? undefined : data.taskLibraries(batchId).find(l=>l.version_id===version.id);
    if (batchId !== undefined && !membership) return reply.code(404).send({error:"批次与问题集版本不匹配"});
    return { ...version,previous:previous ? data.version(previous.id)?.questions : null,
      selectedQuestionIds:membership ? data.rows<{question_id:number}>("SELECT DISTINCT question_id FROM tasks WHERE task_library_id=? ORDER BY id",membership.id).map(t=>t.question_id) : null };
  });
  app.post("/api/libraries/:id/questions/:qid/move",req => {
    const p = scoped.parse(req.params);
    libraries.move(p.id,p.qid,z.object({direction:z.union([z.literal(-1),z.literal(1)])}).parse(req.body).direction);
    return {ok:true};
  });
  app.put("/api/libraries/:id/question-set-type",req => {
    const library = libraries.get(params.parse(req.params).id);
    const value = z.object({questionSetType}).parse(req.body).questionSetType;
    data.run("UPDATE libraries SET question_set_type=? WHERE id=?",value,library.id);
    return {ok:true};
  });
  app.get("/api/libraries/:id/questions",req => libraries.list(params.parse(req.params).id));
  app.post("/api/libraries/:id/questions",req => libraries.import(params.parse(req.params).id,z.object({text:z.string().max(1500000)}).parse(req.body).text));
  app.patch("/api/libraries/:id/questions/:qid",req => {
    const p = scoped.parse(req.params);
    libraries.edit(p.id,p.qid,z.object({text:questionText.optional(),enabled:z.boolean().optional()}).parse(req.body));
    return {ok:true};
  });
  app.delete("/api/libraries/:id/questions/:qid",req => {
    const p = scoped.parse(req.params);
    libraries.delete(p.id,p.qid);
    return {ok:true};
  });
  const readRule = (body: unknown, ruleId?: number) => {
    const input = ruleInput.parse(body);
    if (input.config.mode==="weekly" && input.total===null &&
      !queue.rules.list().some(rule=>rule.id===ruleId && rule.total===null))
      throw new Error("请填写执行总次数");
    for (const selection of input.config.libraries) {
      if (selection.questionIds) throw new Error("定时规则运行问题集中的全部启用问题");
      const existing = ruleId && queue.rules.list().find(rule=>rule.id===ruleId)?.config.libraries.some(l=>l.libraryId===selection.libraryId);
      if (!existing) libraries.get(selection.libraryId);
    }
    return input;
  };
  app.get("/api/schedule-rules",() => queue.rules.list());
  app.post("/api/schedule-rules",req => {
    const input = readRule(req.body);
    queue.tick();
    return {id:queue.rules.save(input)};
  });
  app.put("/api/schedule-rules/:id",req => {
    const ruleId = params.parse(req.params).id;
    const input = readRule(req.body,ruleId);
    queue.tick();
    return {id:queue.rules.save(input,ruleId)};
  });
  app.patch("/api/schedule-rules/:id",req => {
    const ruleId = params.parse(req.params).id;
    const {enabled} = z.object({enabled:z.boolean()}).parse(req.body);
    if (!queue.rules.list().some(rule=>rule.id===ruleId)) throw new Error("定时规则不存在");
    queue.tick();
    queue.rules.enable(ruleId,enabled);
    return {ok:true};
  });
  app.delete("/api/schedule-rules/:id",req => {
    queue.tick();
    queue.rules.delete(params.parse(req.params).id);
    return {ok:true};
  });
  app.get("/api/batches",() => data.batchRows());
  app.post("/api/batches",req => ({id:queue.createExecution(setup.parse(req.body))}));
  app.put("/api/batches/:id/export-labels",req => {
    const batchId = params.parse(req.params).id;
    const labels = labelInput.parse(req.body);
    if (!data.one("SELECT id FROM batches WHERE id=? AND deleted_at IS NULL",batchId)) throw new Error("任务不存在");
    const memberships = data.taskLibraries(batchId);
    if (labels.libraries.length!==memberships.length || memberships.some(m=>!labels.libraries.some(l=>l.id===m.id)))
      throw new Error("请为该任务的每个问题集填写属性");
    data.transaction(()=>{
      data.run("UPDATE batches SET data_type=? WHERE id=?",labels.dataType,batchId);
      for (const library of labels.libraries) data.run("UPDATE task_libraries SET question_set_type=? WHERE id=?",library.questionSetType,library.id);
    });
    return {ok:true};
  });
  app.post("/api/batches/delete",async req => {
    await queue.removeExecutions(z.object({ids}).parse(req.body).ids);
    return {ok:true};
  });
  app.post("/api/batches/:id/:action",async req => {
    const p = params.extend({action:z.enum(["start","pause","resume","cancel"])}).parse(req.params);
    await queue.action(p.id,p.action);
    return {ok:true};
  });
  app.get("/api/tasks",req => {
    const {batchId,status} = batchQuery.extend({status:z.string().optional()}).parse(req.query);
    const tasks = data.taskRows(batchId).filter(t => !status || status === t.status || status === "anomaly" && ["partial","failed","skipped"].includes(t.status))
      .map(t => ({id:t.id,batchId:t.batch_id,question:t.question_text,library:t.group_name,status:t.status,error:t.error,attempts:t.attempts,runNumber:t.run_number ?? 1}));
    return tasks;
  });
  app.post("/api/tasks/repair",async req => {
    const {taskIds} = z.object({taskIds:ids.optional()}).parse(req.body ?? {});
    return {count:await queue.repair(taskIds)};
  });
  app.get("/api/missed-slots",() => queue.missed());
  app.post("/api/missed-slots/replay",req => queue.replay(z.object({ids}).parse(req.body).ids));
  app.get("/api/doubao",() => ({status:queue.collector.state,inUse:!!queue.current,
    captureNetwork:data.getSetting<boolean>(networkSetting) === true,networkProvider}));
  app.put("/api/doubao/network",req => {
    const {enabled} = z.object({enabled:z.boolean()}).parse(req.body);
    data.setSetting(networkSetting,enabled);
    return {enabled};
  });
  app.post("/api/doubao/login",async () => ({status:await queue.browserAction("login")}));
  app.post("/api/doubao/check",async () => ({status:await queue.collector.check()}));
  app.post("/api/doubao/test",req => queue.browserAction("test",z.object({question:questionText}).parse(req.body).question));
  app.get("/api/results/batches",() => data.batchRows().filter(batch=>batch.exportable));
  type Results = ReturnType<Data["results"]>;
  const summarize = (records: Results) => records.map(({taskId,batchId,library,question,status,finishedAt,runNumber}) =>
    ({taskId,batchId,library,question,status,finishedAt,runNumber}));
  app.get("/api/results",req => summarize(data.results(batchQuery.parse(req.query).batchId)));
  app.get("/api/results/:id",(req,reply) => data.getResult(params.parse(req.params).id) ?? reply.code(404).send({error:"结果不存在"}));

  const missingLabels = (batches: ReturnType<Data["batchRows"]>) => batches.filter(batch=>
    !batch.data_type || batch.libraries.some(library=>!library.question_set_type));
  const conflict = (message: string) => Object.assign(new Error(message),{statusCode:409});
  const checkLabels = (missing: ReturnType<Data["batchRows"]>) => {
    if (missing.length) throw conflict("请先补齐导出标签 "+missing.map(batch=>
      `#${batch.id} ${[!batch.data_type ? "数据类型" : null,...batch.libraries.filter(l=>!l.question_set_type).map(l=>l.name)].filter(Boolean).join("、")}`).join("；"));
  };
  const selection = (body: unknown) => {
    const requested = [...new Set(z.object({ids}).parse(body).ids)].sort((a,b)=>b-a);
    const byId = new Map(data.batchRows().map(batch=>[batch.id,batch]));
    const unavailableIds = requested.filter(id=>!byId.get(id)?.exportable);
    const available = requested.flatMap(id=>{
      const batch=byId.get(id);
      return batch?.exportable ? [batch] : [];
    });
    return {unavailableIds,missing:missingLabels(available),records:available.flatMap(batch=>data.results(batch.id))};
  };

  app.post("/api/results/selection",req => {
    const scope=selection(req.body);
    return {...scope,records:summarize(scope.records)};
  });
  const selectedExport = (body: unknown) => {
    const {unavailableIds,missing,records}=selection(body);
    if (unavailableIds.length) throw conflict("任务已删除或没有可导出的记录 "+unavailableIds.map(id=>`#${id}`).join("、"));
    checkLabels(missing);
    return records;
  };
  const existingExport = (query: unknown) => {
    const records=data.results(batchQuery.parse(query).batchId);
    const included=new Set(records.map(row=>row.batchId));
    checkLabels(missingLabels(data.batchRows().filter(batch=>included.has(batch.id))));
    return records;
  };
  const downloadJson = (reply: FastifyReply, records: Results) => {
    reply.header("Content-Disposition","attachment; filename=seegeo-results.json");
    return {schemaVersion:5,records:exportScope(data,undefined,records)};
  };
  const downloadExcel = async (reply: FastifyReply, records: Results) => {
    const bytes=await workbook(exportScope(data,undefined,records));
    return reply.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      .header("Content-Disposition","attachment; filename=seegeo-results.xlsx").send(Buffer.from(bytes));
  };
  app.get("/api/export/results.json",(req,reply) => downloadJson(reply,existingExport(req.query)));
  app.get("/api/export/results.xlsx",(req,reply) => downloadExcel(reply,existingExport(req.query)));
  app.post("/api/export/results.json",(req,reply) => downloadJson(reply,selectedExport(req.body)));
  app.post("/api/export/results.xlsx",(req,reply) => downloadExcel(reply,selectedExport(req.body)));
  const workbookType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const privateResponse = (reply: import("fastify").FastifyReply) => reply.header("Cache-Control","no-store");
  const credentialInput = z.object({
    deepseekKey:z.string().trim().max(4096),dashscopeKey:z.string().trim().max(4096),
    endpoint:z.string().trim().max(512),
  });
  const analysisInput = z.object({
    batchId:id.optional(),ids:ids.optional(),targetBrand:z.string().trim().min(1,"请填写目标品牌").max(120),
    aliases:z.array(z.string().trim().min(1).max(120)).max(100),
  });
  app.get("/api/publication-links", () => publicationLinks(data).map(({id,url}) => ({id,url,domain:publicationDomain(url)})));
  app.post("/api/publication-links", req => {
    const {url} = publishedUrl.parse(req.body);
    if (data.one("SELECT id FROM publication_links WHERE url=?",url)) throw new Error("这个链接已保存");
    const domain = publicationDomain(url);
    return data.transaction(() => {
      data.run("INSERT OR IGNORE INTO publication_channels(name) VALUES(?)",domain);
      const channel = data.one<{id:number}>("SELECT id FROM publication_channels WHERE name=?",domain)!;
      return {id:Number(data.run("INSERT INTO publication_links(channel_id,url) VALUES(?,?)",channel.id,url).lastInsertRowid)};
    });
  });
  app.patch("/api/publication-links/:id", req => {
    const {id} = params.parse(req.params);
    const {url} = publishedUrl.parse(req.body);
    if (data.one("SELECT id FROM publication_links WHERE url=? AND id<>?",url,id)) throw new Error("这个链接已保存");
    if (!data.run("UPDATE publication_links SET url=? WHERE id=?",url,id).changes) throw new Error("投放链接不存在");
    return {ok:true};
  });
  app.delete("/api/publication-links/:id", req => {
    if (!data.run("DELETE FROM publication_links WHERE id=?",params.parse(req.params).id).changes) throw new Error("投放链接不存在");
    return {ok:true};
  });

  const jobParams = z.object({jobId:z.uuid()});
  app.get("/api/export/analysis-settings",(_req,reply) => {
    privateResponse(reply);
    return analysis.settings();
  });
  app.put("/api/export/analysis-settings",(req,reply) => {
    privateResponse(reply);
    return analysis.saveCredentials(credentialInput.parse(req.body));
  });
  app.post("/api/export/analysis-jobs",(req,reply) => {
    const {batchId,ids:selectedIds,targetBrand,aliases} = analysisInput.parse(req.body);
    if (batchId !== undefined && selectedIds) throw Object.assign(new Error("请选择一种导出范围"),{statusCode:400});
    const records = selectedIds ? selectedExport({ids:selectedIds}) : existingExport({batchId});
    const job = analysis.start(analysisScope(data,records), {targetBrand,aliases:[...new Set(aliases)]},publicationLinks(data).map(link=>link.url));
    return privateResponse(reply).code(202).send(job);
  });
  app.get("/api/export/analysis-jobs/:jobId",(req,reply) => {
    privateResponse(reply);
    return analysis.status(jobParams.parse(req.params).jobId);
  });
  app.get("/api/export/analysis-jobs/:jobId/file",async (req,reply) => {
    const stream = await analysis.download(jobParams.parse(req.params).jobId);
    return privateResponse(reply).type(workbookType)
      .header("Content-Disposition",`attachment; filename=${analysisFilename}`).send(stream);
  });
  app.addHook("onClose",() => analysis.close());
  if (assets) await app.register(serve,{root:fileURLToPath(new URL("../dist",import.meta.url))});
  return app;
}
