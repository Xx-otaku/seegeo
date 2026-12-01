import type { Data, Plan, QuestionSetType } from "./data.js";

const shanghai = 8 * 3600000;
const day = 86400000;
const localDay = (time: number) => Math.floor((time + shanghai) / day);
const stamp = (time: number) => new Date(time).toISOString();

export type TaskSelection = { libraryId:number; questionSetType:QuestionSetType|null; runs:number; questionIds?:number[] };
export type TaskSetup = { libraries:TaskSelection[]; dataType:string|null };
export type RuleSetup = TaskSetup & ( {mode:"dates"; dates:string[]} | {mode:"weekly"; weekdays:number[]; times:string[]} );
type Rule = { id:number; name:string; config:string; enabled:number; total:number|null; used:number; cursor:number; anchor_day:number|null; deleted_at:string|null };
type RuleSlot = { id:number; rule_id:number; planned_at:string; state:string; batch_id:number|null; reason:string|null; selection:string|null; data_type:string|null; library_name:string };
type Execute = (setup:TaskSetup,trigger:string,planned:string,now:number) => number;

function slotsBetween(plan: Pick<Plan,"weekdays"|"times">, from: number, until: number, limit = Infinity) {
  const slots: number[] = [];
  if (limit <= 0 || !plan.weekdays.length || !plan.times.length) return slots;
  const times = [...new Set(plan.times)].sort();
  for (let date = localDay(from); date <= localDay(until); date++) {
    if (!plan.weekdays.includes(new Date(date * day).getUTCDay())) continue;
    for (const time of times) {
      const [hour, minute] = time.split(":").map(Number);
      const slot = date * day - shanghai + (hour * 60 + minute) * 60000;
      if (slot > from && slot <= until) slots.push(slot);
      if (slots.length >= limit) return slots;
    }
  }
  return slots;
}

function occurrences(config: RuleSetup, from: number, until: number, limit: number) {
  if (config.mode === "weekly") return slotsBetween(config,from,until,limit);
  return [...new Set(config.dates.map(date=>Date.parse(date)))].sort((a,b)=>a-b)
    .filter(slot=>slot>from && slot<=until).slice(0,limit);
}
const ready = (config: RuleSetup) => !!config.dataType && config.libraries.every(library=>!!library.questionSetType);
function label(type: string|null, anchor: number, date: number) {
  const match = type?.match(/^常规监测W(\d+)D(\d)$/);
  if (!match) return type;
  const index = (Number(match[1])-1)*7 + Number(match[2])-1 + Math.max(0,date-anchor);
  return `常规监测W${Math.floor(index/7)+1}D${index%7+1}`;
}

export class TaskRules {
  constructor(private data: Data, private execute: Execute) {}
  list(now = Date.now()) {
    return this.data.rows<Rule>("SELECT * FROM schedule_rules WHERE deleted_at IS NULL ORDER BY id").map(rule=>{
      const config = JSON.parse(rule.config) as RuleSetup;
      const missing = !ready(config);
      const pending = rule.total === null || rule.used < rule.total;
      const next = rule.enabled && !missing && pending
        ? occurrences(config,Math.max(rule.cursor,now-1),config.mode==="dates"?Infinity:now+8*day,1)[0] : undefined;
      return { id:rule.id,name:rule.name,enabled:!!rule.enabled,total:rule.total,used:rule.used,
        config,missing,next:next === undefined ? null : stamp(next) };
    });
  }
  save(input: {name:string; enabled:boolean; total:number|null; config:RuleSetup}, id?:number, now=Date.now()) {
    const existing = id === undefined ? undefined : this.data.one<Rule>("SELECT * FROM schedule_rules WHERE id=? AND deleted_at IS NULL",id);
    if (id !== undefined && !existing) throw new Error("定时规则不存在");
    if (input.config.mode === "dates" && input.config.dates.some(date=>Date.parse(date)<=now)) throw new Error("请选择未来的执行时间");
    const total = input.config.mode === "dates" ? (existing?.used ?? 0)+input.config.dates.length : input.total;
    if (total !== null && total < (existing?.used ?? 0)) throw new Error("执行总次数不能小于已计入次数");
    const args = [input.name,JSON.stringify(input.config),Number(input.enabled),total,now] as const;
    if (existing) {
      this.data.run("UPDATE schedule_rules SET name=?,config=?,enabled=?,total=?,cursor=? WHERE id=?",...args,existing.id);
      return existing.id;
    }
    return Number(this.data.run("INSERT INTO schedule_rules(name,config,enabled,total,cursor) VALUES(?,?,?,?,?)",...args).lastInsertRowid);
  }
  enable(id: number, enabled: boolean, now=Date.now()) {
    const result = this.data.run("UPDATE schedule_rules SET enabled=?,cursor=? WHERE id=? AND deleted_at IS NULL AND enabled<>?",Number(enabled),now,id,Number(enabled));
    return !!result.changes;
  }
  delete(id: number, now=Date.now()) {
    this.data.run("UPDATE schedule_rules SET deleted_at=?,enabled=0 WHERE id=? AND deleted_at IS NULL",stamp(now),id);
  }
  tick(now: number, missed: boolean) {
    this.data.transaction(()=>{
      const due = this.data.rows<Rule>("SELECT * FROM schedule_rules WHERE enabled=1 AND deleted_at IS NULL AND cursor<?",now)
        .flatMap(rule=>{
          const config = JSON.parse(rule.config) as RuleSetup;
          if (!ready(config)) return [];
          const remaining = rule.total === null ? Infinity : rule.total-rule.used;
          const times = occurrences(config,rule.cursor,now,remaining);
          this.data.run("UPDATE schedule_rules SET cursor=? WHERE id=?",now,rule.id);
          const anchor = rule.anchor_day ?? (times.length ? localDay(times[0]) : null);
          if (anchor !== null && rule.anchor_day === null) this.data.run("UPDATE schedule_rules SET anchor_day=? WHERE id=?",anchor,rule.id);
          return times.map(time=>({rule,config,time,anchor:anchor!}));
        }).sort((a,b)=>a.time-b.time || a.rule.id-b.rule.id);
      for (const {rule,config,time,anchor} of due) {
        const planned = stamp(time);
        const dataType = label(config.dataType,anchor,localDay(time));
        const setup = {libraries:config.libraries,dataType};
        const inserted = this.data.run("INSERT OR IGNORE INTO rule_slots(rule_id,planned_at,state,reason,selection,data_type) VALUES(?,?,?,?,?,?)",
          rule.id,planned,missed?"missed":"queued",missed?"SeeGeo 未运行或 Mac 休眠":null,JSON.stringify(setup.libraries),dataType);
        if (!inserted.changes) continue;
        this.data.run("UPDATE schedule_rules SET used=used+1 WHERE id=?",rule.id);
        if (!missed) this.recordExecution(Number(inserted.lastInsertRowid),this.execute(setup,"schedule",planned,now),"queued");
      }
    });
  }
  missed() {
    return this.data.rows<RuleSlot>(`SELECT s.*,r.name library_name FROM rule_slots s JOIN schedule_rules r ON r.id=s.rule_id
      WHERE s.state IN ('missed','retrieved','not_run') ORDER BY s.planned_at DESC,s.id DESC`).map(slot=>{
      const config = JSON.parse(this.data.one<Rule>("SELECT * FROM schedule_rules WHERE id=?",slot.rule_id)!.config) as RuleSetup;
      return {...slot,canReplay:slot.state==="missed" && (slot.selection!==null || ready(config))};
    });
  }
  replay(ids: number[], now=Date.now()) {
    return this.data.transaction(()=>{
      const batches: number[] = [], skipped: number[] = [];
      for (const slot of this.missed().filter(slot=>ids.includes(slot.id)).reverse()) {
        if (slot.batch_id !== null) { batches.push(slot.batch_id); continue; }
        if (!slot.canReplay) { skipped.push(slot.id); continue; }
        const rule = this.data.one<Rule>("SELECT * FROM schedule_rules WHERE id=?",slot.rule_id)!;
        const config = JSON.parse(rule.config) as RuleSetup;
        const setup = slot.selection ? {libraries:JSON.parse(slot.selection) as TaskSelection[],dataType:slot.data_type}
          : {libraries:config.libraries,dataType:label(config.dataType,rule.anchor_day ?? localDay(Date.parse(slot.planned_at)),localDay(Date.parse(slot.planned_at)))};
        const batch = this.execute(setup,"missed",slot.planned_at,now);
        this.recordExecution(slot.id,batch,"retrieved");
        batches.push(batch);
      }
      return {batches,skipped};
    });
  }
  private recordExecution(slot: number,batch: number,state: string) {
    const skipped = this.data.one<{control_state:string}>("SELECT control_state FROM batches WHERE id=?",batch)?.control_state === "not_run";
    this.data.run("UPDATE rule_slots SET state=?,batch_id=?,reason=? WHERE id=?",
      skipped?"not_run":state,batch,skipped?"所有问题集均不可用":null,slot);
  }
}
