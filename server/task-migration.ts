import type { Data } from "./data.js";

export function migrateExecutionTasks(data: Data) {
  const {db} = data;
  const tasks = data.one<{sql:string}>("SELECT sql FROM sqlite_master WHERE name='tasks'")!.sql;
  const indexes = data.rows<{sql:string}>("SELECT sql FROM sqlite_master WHERE tbl_name='tasks' AND type='index' AND sql IS NOT NULL");
  const columns = data.rows<{name:string}>("PRAGMA table_info(tasks)").map(column=>`"${column.name}"`).join(",");
  const definition = tasks.replace(/^CREATE TABLE (?:IF NOT EXISTS )?tasks/i,"CREATE TABLE tasks_v10")
    .replace(/,\s*UNIQUE\(batch_id, question_id, platform\)\s*\)$/i,
      ", run_number INTEGER NOT NULL DEFAULT 1, task_library_id INTEGER REFERENCES task_libraries(id), UNIQUE(batch_id, question_id, platform, run_number))");
  if (!definition.includes("run_number")) throw new Error("无法迁移采集记录约束");

  db.exec(`
    ALTER TABLE batches ADD COLUMN deleted_at TEXT;
    CREATE TABLE task_libraries(
      id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL REFERENCES batches(id), library_id INTEGER REFERENCES libraries(id),
      name TEXT NOT NULL, version_id INTEGER REFERENCES library_versions(id), question_set_type TEXT,
      runs INTEGER NOT NULL DEFAULT 1, selected_count INTEGER NOT NULL DEFAULT 0, reason TEXT
    );
    CREATE INDEX task_libraries_batch ON task_libraries(batch_id,id);
    INSERT INTO task_libraries(batch_id,library_id,name,version_id,question_set_type,selected_count)
      SELECT b.id,COALESCE(b.library_id,q.library_id),COALESCE(b.library_name,NULLIF(t.group_name,''),l.name,'历史问题集'),
        b.version_id,b.question_set_type,COUNT(t.id)
      FROM batches b JOIN tasks t ON t.batch_id=b.id AND t.platform='doubao'
        JOIN questions q ON q.id=t.question_id LEFT JOIN libraries l ON l.id=q.library_id
      GROUP BY b.id,COALESCE(b.library_id,q.library_id),COALESCE(b.library_name,NULLIF(t.group_name,''),l.name,'历史问题集');
    ${definition};
    INSERT INTO tasks_v10(${columns}) SELECT ${columns} FROM tasks;
    DROP TABLE tasks;
    ALTER TABLE tasks_v10 RENAME TO tasks;
    ${indexes.map(index=>index.sql+";").join("\n")}
    UPDATE tasks SET task_library_id=(
      SELECT membership.id FROM task_libraries membership
      JOIN batches b ON b.id=tasks.batch_id JOIN questions q ON q.id=tasks.question_id
      LEFT JOIN libraries l ON l.id=q.library_id
      WHERE membership.batch_id=b.id AND membership.library_id IS COALESCE(b.library_id,q.library_id)
        AND membership.name=COALESCE(b.library_name,NULLIF(tasks.group_name,''),l.name,'历史问题集')
    ) WHERE platform='doubao';
    CREATE TABLE schedule_rules(
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, config TEXT NOT NULL, enabled INTEGER NOT NULL,
      total INTEGER, used INTEGER NOT NULL DEFAULT 0, cursor INTEGER NOT NULL, anchor_day INTEGER,
      deleted_at TEXT
    );
    CREATE TABLE rule_slots(
      id INTEGER PRIMARY KEY, rule_id INTEGER NOT NULL REFERENCES schedule_rules(id),
      planned_at TEXT NOT NULL, state TEXT NOT NULL, batch_id INTEGER REFERENCES batches(id),
      reason TEXT, selection TEXT, data_type TEXT, UNIQUE(rule_id,planned_at)
    );
  `);
  type Legacy = {id:number; name:string; schedule:string|null; cursor:number|null; question_set_type:string|null};
  for (const library of data.rows<Legacy>(`SELECT * FROM libraries WHERE schedule IS NOT NULL
    OR EXISTS(SELECT 1 FROM schedule_slots s WHERE s.library_id=libraries.id)`)) {
    const plan = library.schedule ? JSON.parse(library.schedule) : { enabled:false,weekdays:[],times:[] };
    const config = { ...plan, mode:"weekly", libraries:[{libraryId:library.id,questionSetType:library.question_set_type,runs:1}], dataType:null };
    const rule = data.run(`INSERT INTO schedule_rules(name,config,enabled,cursor,used,deleted_at)
      VALUES(?,?,?,?,(SELECT COUNT(*) FROM schedule_slots WHERE library_id=?),
      (SELECT deleted_at FROM libraries WHERE id=?))`,
      library.name,JSON.stringify(config),Number(plan.enabled),library.cursor ?? Date.now(),library.id,library.id);
    data.run(`INSERT INTO rule_slots(id,rule_id,planned_at,state,batch_id,reason)
      SELECT id,?,planned_at,state,batch_id,reason FROM schedule_slots WHERE library_id=?`,Number(rule.lastInsertRowid),library.id);
  }
  if (data.rows("PRAGMA foreign_key_check").length) throw new Error("数据库迁移外键校验失败");
  db.exec("PRAGMA user_version=10");
}
