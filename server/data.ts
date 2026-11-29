import { join, dirname } from "node:path";
import { mkdirSync, chmodSync } from "node:fs";
import ExcelJS from "exceljs";
import { dataDir } from "./config.js";
import type { CaptureEnvironment } from "./environment.js";
import { Store } from "./store.js";

export type Library = { id: number; name: string; deleted_at: string | null; schedule: string | null; cursor: number | null };
export type SnapshotQuestion = { id: number; text: string; enabled: boolean; version: number };
export type LibraryVersion = { id: number; libraryId: number; version: number; createdAt: string; questions: SnapshotQuestion[] };
type VersionRow = Omit<LibraryVersion, "questions"> & { questions: string };
export type Batch = { version_id: number | null; selected_count: number | null; id: number; library_id: number | null; library_name: string | null; control_state: string; scheduled_at: string | null; actual_at: string | null; trigger: string; created_at: string; finished_at: string | null };
export type Slot = { id: number; library_id: number; library_name: string; planned_at: string; state: string; batch_id: number | null; reason: string | null };
export type Plan = { weekdays: number[]; times: string[]; enabled: boolean };

export class Data extends Store {
  constructor(path = join(dataDir, "seegeo.sqlite")) {
    super(path);
    const version = this.one<{ user_version: number }>("PRAGMA user_version")!.user_version;
    if (version === 8) return;
    if (path !== ":memory:") {
      const folder = join(dirname(path), "backups");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const backup = join(folder, `before-v${version < 7 ? 7 : 8}-${Date.now()}.sqlite`);
      this.db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
      chmodSync(backup, 0o600);
    }
    this.transaction(() => {
      if (version < 7) this.db.exec(`
      CREATE TABLE libraries(id INTEGER PRIMARY KEY, name TEXT NOT NULL, deleted_at TEXT, schedule TEXT, cursor INTEGER);
      CREATE UNIQUE INDEX live_library_names ON libraries(name) WHERE deleted_at IS NULL;
      INSERT INTO libraries(name) SELECT DISTINCT COALESCE(NULLIF(TRIM(group_name),''),'默认问题库') FROM questions;
      ALTER TABLE questions ADD COLUMN library_id INTEGER REFERENCES libraries(id);
      UPDATE questions SET library_id=(SELECT id FROM libraries WHERE name=COALESCE(NULLIF(TRIM(questions.group_name),''),'默认问题库'));
      CREATE INDEX questions_library ON questions(library_id,id);
      ALTER TABLE batches ADD COLUMN library_id INTEGER REFERENCES libraries(id);
      ALTER TABLE batches ADD COLUMN library_name TEXT;
      ALTER TABLE batches ADD COLUMN actual_at TEXT;
      ALTER TABLE batches ADD COLUMN queued_at TEXT;
      ALTER TABLE tasks ADD COLUMN recaptured_at TEXT;
      ALTER TABLE tasks ADD COLUMN repair INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN repair_url TEXT;
      ALTER TABLE tasks ADD COLUMN repair_replace INTEGER NOT NULL DEFAULT 0;
      UPDATE batches SET actual_at=(SELECT MIN(started_at) FROM tasks WHERE batch_id=batches.id);
      UPDATE batches SET control_state='paused'
        WHERE finished_at IS NULL AND EXISTS(SELECT 1 FROM tasks WHERE batch_id=batches.id AND platform='doubao' AND deleted_at IS NULL);
      CREATE TABLE schedule_slots(id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL REFERENCES libraries(id),
        library_name TEXT NOT NULL, planned_at TEXT NOT NULL, state TEXT NOT NULL, batch_id INTEGER REFERENCES batches(id),
        reason TEXT, UNIQUE(library_id, planned_at));
      `);
      this.db.exec(`
        CREATE TABLE library_versions(id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL REFERENCES libraries(id),
          number INTEGER NOT NULL, questions TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(library_id,number));
        ALTER TABLE questions ADD COLUMN position INTEGER;
        ALTER TABLE batches ADD COLUMN version_id INTEGER REFERENCES library_versions(id);
        ALTER TABLE batches ADD COLUMN selected_count INTEGER;
        ALTER TABLE tasks ADD COLUMN environment TEXT;
        ALTER TABLE tasks ADD COLUMN pending_environment TEXT;
        ALTER TABLE tasks ADD COLUMN recapture_method TEXT;
        PRAGMA user_version=8;
      `);
    });
  }
  one<T>(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  rows<T>(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).all(...args) as T[];
  }
  run(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).run(...args);
  }
  versions(libraryId: number) {
    return this.rows<Omit<VersionRow, "questions"> & { total: number }>(
      `SELECT id,library_id libraryId,number version,created_at createdAt,json_array_length(questions) total
       FROM library_versions WHERE library_id=? ORDER BY number DESC`,libraryId);
  }
  version(id: number): LibraryVersion | undefined {
    const row = this.one<VersionRow>(
      "SELECT id,library_id libraryId,number version,created_at createdAt,questions FROM library_versions WHERE id=?",id);
    return row && { ...row, questions: JSON.parse(row.questions) };
  }
  snapshot(libraryId: number, questions: SnapshotQuestion[], createdAt: string) {
    const last = this.one<{ id: number; number: number; questions: string }>(
      "SELECT id,number,questions FROM library_versions WHERE library_id=? ORDER BY number DESC LIMIT 1",libraryId);
    const json = JSON.stringify(questions);
    if (last?.questions === json) return last.id;
    return Number(this.run("INSERT INTO library_versions(library_id,number,questions,created_at) VALUES(?,?,?,?)",
      libraryId,(last?.number ?? 0) + 1,json,createdAt).lastInsertRowid);
  }
  batchQuestionIds(batchId: number) {
    return this.rows<{question_id:number}>("SELECT question_id FROM tasks WHERE batch_id=? AND platform='doubao' ORDER BY id",batchId)
      .map(row => row.question_id);
  }
  batchRows() {
    return this.rows<Batch & { library_version: number | null; version_total: number | null; total: number; done: number }>(`SELECT b.*, v.number library_version, json_array_length(v.questions) version_total, COUNT(t.id) total,
      SUM(t.status IN ('succeeded','partial','failed','skipped','cancelled')) done
      FROM batches b JOIN tasks t ON t.batch_id=b.id AND t.platform='doubao' AND t.deleted_at IS NULL
      LEFT JOIN library_versions v ON v.id=b.version_id GROUP BY b.id ORDER BY b.id DESC`);
  }
  taskRows(batch?: number) {
    return this.tasks({ platform: "doubao", batchId: batch });
  }
  getResult(id: number) {
    const row = this.task(id);
    if (row?.platform !== "doubao") return;
    const batch = this.one<Batch>("SELECT * FROM batches WHERE id=?", row.batch_id)!;
    const extra = this.one<{ recaptured_at: string | null; recapture_method: string | null; environment: string | null }>(
      "SELECT recaptured_at,recapture_method,environment FROM tasks WHERE id=?",id)!;
    const version = batch.version_id === null ? null : this.one<{ number: number; total: number }>(
      "SELECT number,json_array_length(questions) total FROM library_versions WHERE id=?",batch.version_id);
    const environment = extra.environment ? JSON.parse(extra.environment) as CaptureEnvironment : null;
    return {
      taskId: row.id, batchId: row.batch_id, library: batch.library_name || row.group_name || "默认问题库",
      plannedAt: batch.scheduled_at, batchStartedAt: batch.actual_at, question: row.question_text,
      questionId: row.question_id, questionVersion: row.question_version, questionSetVersionId: batch.version_id,
      questionSetVersion: version?.number ?? null, questionSetSize: version?.total ?? null, batchSelectedCount: batch.selected_count,
      environment, searchTriggered: row.mode?.searchTriggered ?? null, recaptureMethod: extra.recapture_method,
      answer: row.answer, conversationUrl: row.conversation_url,
      startedAt: row.started_at, finishedAt: row.finished_at, recapturedAt: extra?.recaptured_at,
      status: row.status, sourceStatus: row.source_status, error: row.error, model: row.model,
      search: row.mode?.sourceEvidence ?? null, sources: row.sources,
      searchSources: row.sources.filter(s => s.kind === "search"),
      citations: row.sources.filter(s => s.kind === "citation"),
    };
  }
  results(batch?: number) {
    return this.taskRows(batch).filter(t => t.answer || t.finished_at && t.status !== "cancelled").map(t => this.getResult(t.id)!);
  }
}

export type ExportBatch = { batchId: number; questionSetVersionId: number; selectedQuestionIds: number[] };
export type ExportRecords = ReturnType<Data["results"]>;

export function exportScope(data: Data, batchId?: number, includeIp = false) {
  const records = data.results(batchId);
  const versions = new Map<number,LibraryVersion>();
  const batches = new Map<number,ExportBatch>();
  for (const record of records) {
    if (!includeIp && record.environment?.network.ip) delete record.environment.network.ip;
    const versionId = record.questionSetVersionId;
    if (versionId === null || batches.has(record.batchId)) continue;
    if (!versions.has(versionId)) versions.set(versionId,data.version(versionId)!);
    batches.set(record.batchId,{batchId:record.batchId,questionSetVersionId:versionId,
      selectedQuestionIds:data.batchQuestionIds(record.batchId)});
  }
  return { records, questionSets:[...versions.values()], batches:[...batches.values()] };
}

export async function workbook(records: ExportRecords, questionSets: LibraryVersion[] = [], batches: ExportBatch[] = []) {
  const book = new ExcelJS.Workbook();
  const answers = book.addWorksheet("回答");
  const sources = book.addWorksheet("信源");
  const questionSheet = book.addWorksheet("问题集版本");
  questionSheet.addRow(["版本 ID","批次 ID","问题库","版本","版本生成时间","顺序","问题 ID","问题版本","问题原文","启用","本批选中"]);
  const byId = new Map(questionSets.map(version => [version.id,version]));
  const batchNames = new Map(records.map(record => [record.batchId,record.library]));
  for (const batch of batches) {
    const version = byId.get(batch.questionSetVersionId)!;
    const selected = new Set(batch.selectedQuestionIds);
    version.questions.forEach((q,index) => questionSheet.addRow([version.id,batch.batchId,batchNames.get(batch.batchId),
      version.version,version.createdAt,index + 1,q.id,q.version,q.text,q.enabled,selected.has(q.id)]));
  }
  answers.addRow(["任务 ID","批次 ID","问题库","原计划时间","批次开始时间","问题","正文","正文引用 URL","顶部搜索 URL","会话","采集开始","采集结束","补采时间","状态","来源状态","异常","问题集版本","版本 ID","问题 ID","问题版本","整库题数","选题数","环境记录","操作系统","系统版本","浏览器及版本","访问端","模型","模型版本","回答模式","实际搜索","公网 IP","IP 查询状态","IP 查询来源","IP 查询时间","国家","省份","城市","环境采样时间","时区","SeeGeo 版本","补采方式"]);
  sources.addRow(["任务 ID","类别","分组/编号","关键词","标题","网站","URL","异常","呈现方式"]);
  const header = answers.getRow(1);
  const continuationColumns = new Map<string, number>();
  const writeText = (row: ExcelJS.Row, column: number, text: string, isUrlList = false) => {
    const characters = Array.from(text);
    const label = header.getCell(column).text;
    for (let offset = 0, part = 0; offset < characters.length; part++) {
      // An Excel cell can store 32,767 UTF-16 units. Keep URL lists on full lines when possible.
      let end = Math.min(offset + 16000, characters.length);
      if (isUrlList && end < characters.length) {
        const newline = characters.lastIndexOf("\n",end - 1);
        if (newline > offset) end = newline + 1;
      }
      let target = column;
      if (part) {
        const continuation = `${label}续 ${part}`;
        target = continuationColumns.get(continuation) ?? header.cellCount + 1;
        continuationColumns.set(continuation,target);
        header.getCell(target).value = continuation;
      }
      const cell = row.getCell(target);
      const chunk = characters.slice(offset,end).join("");
      cell.value = isUrlList ? chunk.trimEnd() : chunk;
      if (isUrlList) cell.alignment = { vertical: "top", wrapText: true };
      offset = end;
    }
  };
  for (const r of records) {
    const env = r.environment;
    const net = env?.network;
    const row = answers.addRow([r.taskId,r.batchId,r.library,r.plannedAt,r.batchStartedAt,r.question,
      null,null,null,r.conversationUrl,r.startedAt,r.finishedAt,r.recapturedAt,r.status,r.sourceStatus,r.error,
      r.questionSetVersion,r.questionSetVersionId,r.questionId,r.questionVersion,r.questionSetSize,r.batchSelectedCount,
      env ? "已记录" : "历史未记录",env?.os.name,env?.os.version,env?.browser,env?.client,env?.modelName ?? r.model,
      env ? env.modelVersion ?? (env.modelStatus === "unavailable" ? "读取失败" : "平台未公开") : null,env?.answerMode,
      r.searchTriggered === null ? "无法判断" : r.searchTriggered ? "已触发" : "未触发",net?.ip,net?.status,net?.provider,
      net?.checkedAt,net?.country,net?.region,net?.city,env?.observedAt,env?.timeZone,env?.seegeoVersion,r.recaptureMethod]);
    writeText(row,7,r.answer ?? "");
    writeText(row,8,r.citations.map(s => s.url).filter(Boolean).join("\n"),true);
    writeText(row,9,r.searchSources.map(s => s.url).filter(Boolean).join("\n"),true);
    for (const s of [...r.searchSources,...r.citations]) {
      const matches = s.searchMatches?.length ? s.searchMatches : [{ group: "", keywords: [], position: s.marker ?? "", title: s.title }];
      for (const m of matches) sources.addRow([r.taskId,s.kind === "search" ? "顶部搜索" : "正文引用",
        [m.group,m.position].filter(Boolean).join("/"),m.keywords.join("、"),m.title,s.site,s.url,s.issue,s.presentation]);
    }
    for (const g of r.search?.groups ?? []) {
      sources.addRow([r.taskId,"搜索组",g.group,g.keywords.join("、"),null,null,null,`报告 ${g.reported}，展示 ${g.visible}，解析 ${g.resolved}${g.issue ? "；"+g.issue : ""}`]);
      for (const missing of g.missing) sources.addRow([r.taskId,"顶部搜索",`${g.group}/${missing.position}`,missing.keywords?.join("、"),missing.title,missing.site,null,"URL 缺失"]);
    }
    for (const tool of r.search?.tools ?? []) sources.addRow([r.taskId,"工具执行",null,null,tool]);
  }
  for (const sheet of [answers,sources,questionSheet]) {
    sheet.views = [{ state: "frozen", ySplit: 1 }];
    sheet.getRow(1).font = { bold: true };
    sheet.columns.forEach(c => { c.width = 22; });
  }
  for (const [number, cell] of [[7,64],[8,62],[9,62]]) answers.getColumn(number).width = cell;
  for (const [label, number] of continuationColumns) answers.getColumn(number).width = label.startsWith("正文续") ? 64 : 62;
  sources.getColumn(7).width = 65;
  questionSheet.getColumn(9).width = 64;
  return book.xlsx.writeBuffer();
}
