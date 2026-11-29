import type { Question } from "./types.js";
import { z } from "zod";
import { type Data, type Library, type Plan } from "./data.js";

export const planSchema = z.object({
  enabled: z.boolean(),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7),
  times: z.array(z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)).max(1440),
}).refine(p => !p.enabled || p.weekdays.length > 0 && p.times.length > 0, "请选择运行星期和时间");

export class Libraries {
  constructor(private data: Data) {}
  all() {
    return this.data.rows<Library>("SELECT * FROM libraries WHERE deleted_at IS NULL ORDER BY id")
      .map(l => ({ id: l.id, name: l.name, schedule: l.schedule ? JSON.parse(l.schedule) as Plan : null }));
  }
  get(id: number) {
    const lib = this.data.one<Library>("SELECT * FROM libraries WHERE id=? AND deleted_at IS NULL", id);
    if (!lib) throw new Error("问题库不存在");
    return lib;
  }
  save(name: string, id?: number) {
    if (id !== undefined) this.get(id);
    const same = this.data.one<{ id: number }>("SELECT id FROM libraries WHERE name=? AND deleted_at IS NULL", name);
    if (same && same.id !== id) throw new Error("问题库名称已存在");
    if (id !== undefined) {
      this.data.run("UPDATE libraries SET name=? WHERE id=?",name,id);
      return id;
    }
    return Number(this.data.run("INSERT INTO libraries(name) VALUES(?)",name).lastInsertRowid);
  }
  list(id: number) {
    this.get(id);
    return this.data.rows<Question>("SELECT * FROM questions WHERE library_id=? AND deleted_at IS NULL ORDER BY COALESCE(position,id),id",id);
  }
  move(id: number, question: number, direction: -1 | 1) {
    this.data.transaction(() => {
      const list = this.list(id);
      const index = list.findIndex(q => q.id === question);
      if (index < 0) throw new Error("问题不存在");
      const neighbor = list[index + direction];
      if (!neighbor) return;
      const current = list[index];
      this.data.run("UPDATE questions SET position=? WHERE id=?",neighbor.position ?? neighbor.id,current.id);
      this.data.run("UPDATE questions SET position=? WHERE id=?",current.position ?? current.id,neighbor.id);
    });
  }
  import(id: number, input: string) {
    const lib = this.get(id);
    return this.data.transaction(() => {
      const texts = new Set(this.list(id).map(q => q.text));
      let added = 0, skipped = 0;
      const now = new Date().toISOString();
      for (const line of input.split(/\r?\n|\r/)) {
        const question = line.trim();
        if (!question) continue;
        if (question.length > 20000) throw new Error("单条问题不能超过 20000 字符");
        if (texts.has(question)) { skipped++; continue; }
        this.data.run("INSERT INTO questions(text,group_name,library_id,created_at,updated_at) VALUES(?,?,?,?,?)",question,lib.name,id,now,now);
        texts.add(question);
        added++;
      }
      return { added, skipped };
    });
  }
  edit(id: number, question: number, input: { text?: string; enabled?: boolean }) {
    const list = this.list(id);
    if (!list.some(q => q.id === question)) throw new Error("问题不存在");
    if (input.text && list.some(q => q.id !== question && q.text === input.text)) throw new Error("该问题已在当前库中");
    this.data.updateQuestion(question,input);
  }
  delete(id: number, question: number) {
    if (!this.list(id).some(q => q.id === question)) throw new Error("问题不存在");
    this.data.deleteQuestion(question);
  }
  clear(id: number, removeLibrary: boolean) {
    this.get(id);
    this.data.transaction(() => {
      const now = new Date().toISOString();
      this.data.run("UPDATE questions SET deleted_at=?,enabled=0 WHERE library_id=? AND deleted_at IS NULL",now,id);
      if (removeLibrary) this.data.run("UPDATE libraries SET deleted_at=?,schedule=NULL WHERE id=?",now,id);
    });
  }
  schedule(id: number, p: Plan, now = Date.now()) {
    this.get(id);
    const plan = { enabled: p.enabled, weekdays: [...new Set(p.weekdays)].sort(), times: [...new Set(p.times)].sort() };
    this.data.run("UPDATE libraries SET schedule=?,cursor=? WHERE id=?",JSON.stringify(plan),now,id);
  }
}
