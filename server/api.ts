import Fastify from "fastify";
import serve from "@fastify/static";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { z, ZodError } from "zod";
import { type Data, exportScope, workbook } from "./data.js";
import { type Libraries, planSchema } from "./libraries.js";
import { type Queue } from "./queue.js";

import { networkProvider, networkSetting } from "./environment.js";

const id = z.coerce.number().int().positive();
const ids = z.array(z.number().int().positive()).min(1);
const name = z.string().trim().min(1).max(100);
const questionText = z.string().trim().min(1).max(20000);

export async function appFor(data: Data, libraries: Libraries, queue: Queue, port: number, assets = true) {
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
    const batch = batchId === undefined ? undefined : data.one<{ version_id:number }>("SELECT version_id FROM batches WHERE id=?",batchId);
    if (batchId !== undefined && batch?.version_id !== version.id) return reply.code(404).send({error:"批次与问题集版本不匹配"});
    return { ...version,previous:previous ? data.version(previous.id)?.questions : null,
      selectedQuestionIds:batchId === undefined ? null : data.batchQuestionIds(batchId) };
  });
  app.post("/api/libraries/:id/questions/:qid/move",req => {
    const p = scoped.parse(req.params);
    libraries.move(p.id,p.qid,z.object({direction:z.union([z.literal(-1),z.literal(1)])}).parse(req.body).direction);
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
  app.put("/api/libraries/:id/schedule",req => {
    queue.tick();
    libraries.schedule(params.parse(req.params).id,planSchema.parse(req.body));
    return {ok:true};
  });
  app.get("/api/batches",() => data.batchRows());
  app.post("/api/batches",req => {
    const body = z.object({libraryId:id, questionIds:ids.optional()}).parse(req.body);
    return {id:queue.create(body.libraryId,body.questionIds)};
  });
  app.post("/api/batches/:id/:action",async req => {
    const p = params.extend({action:z.enum(["start","pause","resume","cancel"])}).parse(req.params);
    await queue.action(p.id,p.action);
    return {ok:true};
  });
  app.get("/api/tasks",req => {
    const {batchId,status} = batchQuery.extend({status:z.string().optional()}).parse(req.query);
    const tasks = data.taskRows(batchId).filter(t => !status || status === t.status || status === "anomaly" && ["partial","failed","skipped"].includes(t.status))
      .map(t => ({id:t.id,batchId:t.batch_id,question:t.question_text,library:t.group_name,status:t.status,error:t.error,attempts:t.attempts}));
    return tasks;
  });
  app.post("/api/tasks/delete",async req => {
    await queue.remove(z.object({ids}).parse(req.body).ids);
    return {ok:true};
  });
  app.post("/api/tasks/repair",async () => ({count:await queue.repair()}));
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
  app.get("/api/results/batches",() => {
    const found = new Set(data.results().map(x => x.batchId));
    return data.batchRows().filter(b => found.has(b.id));
  });
  app.get("/api/results",req => data.results(batchQuery.parse(req.query).batchId)
    .map(({taskId,batchId,library,question,status,finishedAt}) => ({taskId,batchId,library,question,status,finishedAt})));
  app.get("/api/results/:id",(req,reply) => data.getResult(params.parse(req.params).id) ?? reply.code(404).send({error:"结果不存在"}));
  const exportQuery = batchQuery.extend({includeIp:z.enum(["0","1"]).optional()});
  const getExport = (query: unknown) => {
    const {batchId,includeIp} = exportQuery.parse(query);
    return exportScope(data,batchId,includeIp === "1");
  };
  app.get("/api/export/results.json",(req,reply) => {
    reply.header("Content-Disposition","attachment; filename=seegeo-results.json");
    return {schemaVersion:4,...getExport(req.query)};
  });
  app.get("/api/export/results.xlsx",async (req,reply) => {
    const {records,questionSets,batches} = getExport(req.query);
    const bytes = await workbook(records,questionSets,batches);
    return reply.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      .header("Content-Disposition","attachment; filename=seegeo-results.xlsx").send(Buffer.from(bytes));
  });
  if (assets) await app.register(serve,{root:fileURLToPath(new URL("../dist",import.meta.url))});
  return app;
}
