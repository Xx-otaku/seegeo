import { join, dirname } from "node:path";
import { mkdirSync, chmodSync } from "node:fs";
import ExcelJS from "exceljs";
import { dataDir } from "./config.js";
import type { CaptureEnvironment } from "./environment.js";
import { migrateExecutionTasks } from "./task-migration.js";
import { Store } from "./store.js";

export type QuestionSetType = "核心问题" | "非核心问题";
export type Library = { question_set_type: QuestionSetType | null; id: number; name: string; deleted_at: string | null; schedule: string | null; cursor: number | null };
export type SnapshotQuestion = { id: number; text: string; enabled: boolean; version: number };
export type LibraryVersion = { id: number; libraryId: number; version: number; createdAt: string; questions: SnapshotQuestion[] };
type VersionRow = Omit<LibraryVersion, "questions"> & { questions: string };
export type TaskLibrary = { id:number; batch_id:number; library_id:number|null; name:string; version_id:number|null; question_set_type:QuestionSetType|null; runs:number; selected_count:number; reason:string|null };
export type Batch = { deleted_at:string|null; data_type: string | null; question_set_type: QuestionSetType | null; version_id: number | null; selected_count: number | null; id: number; library_id: number | null; library_name: string | null; control_state: string; scheduled_at: string | null; actual_at: string | null; trigger: string; created_at: string; finished_at: string | null };
export type Plan = { weekdays: number[]; times: string[]; enabled: boolean };

export class Data extends Store {
  constructor(path = join(dataDir, "seegeo.sqlite")) {
    super(path);
    const version = this.one<{ user_version: number }>("PRAGMA user_version")!.user_version;
    if (version === 10) return;
    if (path !== ":memory:") {
      const folder = join(dirname(path), "backups");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const backup = join(folder, `before-v${version < 7 ? 7 : version < 8 ? 8 : version < 9 ? 9 : 10}-${Date.now()}.sqlite`);
      this.db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
      chmodSync(backup, 0o600);
    }
    this.db.exec("PRAGMA foreign_keys=OFF");
    try {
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
        if (version < 8) this.db.exec(`
          CREATE TABLE library_versions(id INTEGER PRIMARY KEY, library_id INTEGER NOT NULL REFERENCES libraries(id),
            number INTEGER NOT NULL, questions TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(library_id,number));
          ALTER TABLE questions ADD COLUMN position INTEGER;
          ALTER TABLE batches ADD COLUMN version_id INTEGER REFERENCES library_versions(id);
          ALTER TABLE batches ADD COLUMN selected_count INTEGER;
          ALTER TABLE tasks ADD COLUMN environment TEXT;
          ALTER TABLE tasks ADD COLUMN pending_environment TEXT;
          ALTER TABLE tasks ADD COLUMN recapture_method TEXT;
        `);
        if (version < 9) this.db.exec(`
          ALTER TABLE libraries ADD COLUMN question_set_type TEXT;
          ALTER TABLE batches ADD COLUMN question_set_type TEXT;
          ALTER TABLE batches ADD COLUMN data_type TEXT;
          PRAGMA user_version=9;
        `);
        migrateExecutionTasks(this);
      });
    } finally { this.db.exec("PRAGMA foreign_keys=ON"); }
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
    return this.rows<Batch & { library_version: number | null; version_total: number | null; total: number; done: number; exportable:number }>(`SELECT b.*, v.number library_version, json_array_length(v.questions) version_total, COUNT(t.id) total,
      SUM(t.status IN ('succeeded','partial','failed','skipped','cancelled')) done,
      COUNT(CASE WHEN t.answer<>'' OR t.finished_at IS NOT NULL AND t.status<>'cancelled' THEN 1 END) exportable
      FROM batches b LEFT JOIN tasks t ON t.batch_id=b.id AND t.platform='doubao' AND t.deleted_at IS NULL
      LEFT JOIN library_versions v ON v.id=b.version_id WHERE b.deleted_at IS NULL
      GROUP BY b.id HAVING COUNT(t.id)>0 OR b.control_state='not_run' ORDER BY b.id DESC`)
      .map(batch => ({ ...batch, done:batch.done ?? 0, libraries:this.taskLibraries(batch.id) }));
  }
  taskLibraries(batchId: number) {
    return this.rows<TaskLibrary & { version:number|null }>(`SELECT l.*,v.number version FROM task_libraries l
      LEFT JOIN library_versions v ON v.id=l.version_id WHERE l.batch_id=? ORDER BY l.id`,batchId);
  }
  taskRows(batch?: number) {
    return this.tasks({ platform: "doubao", batchId: batch });
  }
  getResult(id: number) {
    const row = this.task(id);
    if (row?.platform !== "doubao") return;
    const batch = this.one<Batch>("SELECT * FROM batches WHERE id=?", row.batch_id)!;
    const extra = this.one<{ task_library_id:number|null; run_number:number; recaptured_at: string | null; recapture_method: string | null; environment: string | null }>(
      "SELECT task_library_id,run_number,recaptured_at,recapture_method,environment FROM tasks WHERE id=?",id)!;
    const membership = this.taskLibraries(batch.id).find(l=>l.id===extra.task_library_id);
    const versionId = membership?.version_id ?? batch.version_id;
    const version = versionId === null ? null : this.one<{ number: number; total: number }>(
      "SELECT number,json_array_length(questions) total FROM library_versions WHERE id=?",versionId);
    const environment = extra.environment ? JSON.parse(extra.environment) as CaptureEnvironment : null;
    return {
      taskId: row.id, batchId: row.batch_id, library: membership?.name || batch.library_name || row.group_name || "默认问题库",
      plannedAt: batch.scheduled_at, batchStartedAt: batch.actual_at, question: row.question_text,
      questionId: row.question_id, questionVersion: row.question_version, questionSetVersionId: versionId, taskLibraryId:extra.task_library_id, runNumber:extra.run_number,
      questionSetType:membership?.question_set_type ?? null, dataType:batch.data_type,
      questionSetVersion: version?.number ?? null, questionSetSize: version?.total ?? null, batchSelectedCount: membership?.selected_count ?? batch.selected_count,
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

export function exportScope(data: Data, batchId?: number, records = data.results(batchId)) {
  return records.map(r => {
    return {
      dataType:r.dataType, questionSetType:r.questionSetType,
      startedAt:r.startedAt, finishedAt:r.finishedAt, platform:"豆包",
      question:r.question, answer:r.answer,
      searchUrls:r.searchSources.flatMap(s => s.url ? [s.url] : []),
      citationUrls:r.citations.flatMap(s => s.url ? [s.url] : []),
      conversationUrl:r.conversationUrl,
    };
  });
}

export function analysisScope(data: Data, records: ReturnType<Data["results"]>) {
  const classifications = new Map(data.rows<{id:number; question_set_type:QuestionSetType}>(
    "SELECT q.id,l.question_set_type FROM questions q JOIN libraries l ON l.id=q.library_id " +
    "WHERE q.deleted_at IS NULL AND l.deleted_at IS NULL AND l.question_set_type IN ('核心问题','非核心问题')",
  ).map(row => [row.id,row.question_set_type]));
  return exportScope(data, undefined, records).map((record, index) => ({
    ...record, batchId:records[index].batchId, runNumber:records[index].runNumber,
    answerId:records[index].taskId,
    currentQuestionSetType:classifications.get(records[index].questionId) ?? null,
  }));
}

export async function workbook(records: ReturnType<typeof exportScope>) {
  const book = new ExcelJS.Workbook();
  const answers = book.addWorksheet("回答");
  answers.addRow(["数据类型","问题集属性","开始时间","结束时间","AI 平台","问题","正文","搜索 URL","正文引用 URL","会话链接"]);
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
    const row = answers.addRow([r.dataType,r.questionSetType,r.startedAt,r.finishedAt,r.platform,r.question,
      null,null,null,r.conversationUrl]);
    writeText(row,7,r.answer ?? "");
    writeText(row,8,r.searchUrls.join("\n"),true);
    writeText(row,9,r.citationUrls.join("\n"),true);
  }
  answers.views = [{ state:"frozen", ySplit:1 }];
  header.font = { bold:true };
  answers.columns.forEach(column => { column.width = 24; });
  for (const [number,width] of [[6,48],[7,64],[8,62],[9,62],[10,62]]) answers.getColumn(number).width = width;
  for (const [label, number] of continuationColumns) answers.getColumn(number).width = label.startsWith("正文续") ? 64 : 62;
  return book.xlsx.writeBuffer();
}
