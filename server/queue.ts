import { type Batch, type Data, type Library, type Plan, type Slot } from "./data.js";
import { type Libraries } from "./libraries.js";
import { CollectorError, type Capture } from "./types.js";
import type { CaptureEnvironment } from "./environment.js";
import { type Doubao } from "./doubao.js";

const shanghai = 8 * 3600000;
const day = 24 * 3600000;
const stamp = (time = Date.now()) => new Date(time).toISOString();
const terminal = "'succeeded','partial','failed','skipped','cancelled'";
type Collector = Pick<Doubao, "fresh" | "restore" | "interrupt" | "check" | "close" | "login" | "state">;
type PendingEnvironment = { url: string | null; environment: CaptureEnvironment };
type Repair = { repair: number; repair_url: string | null; repair_replace: number; pending_environment: string | null };

export function slotsBetween(plan: Plan, from: number, until: number) {
  const slots: number[] = [];
  for (let midnight = Math.floor((from + shanghai) / day) * day; midnight <= until + shanghai; midnight += day) {
    if (!plan.weekdays.includes(new Date(midnight).getUTCDay())) continue;
    for (const time of plan.times) {
      const [hour, minute] = time.split(":").map(Number);
      const slot = midnight - shanghai + (hour * 60 + minute) * 60000;
      if (slot > from && slot <= until) slots.push(slot);
    }
  }
  return slots;
}

export class Queue {
  current: { id: number; batch: number; controller: AbortController } | null = null;
  private cycle?: Promise<void>;
  private lastTick: number | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private exclusive = false;
  private stopped = false;
  private held: number | null = null;
  private control: Promise<unknown> = Promise.resolve();
  constructor(private data: Data, private libraries: Libraries, readonly collector: Collector) {}

  private serialize<T>(fn: () => Promise<T> | T) {
    const next = this.control.then(fn);
    this.control = next.catch(() => {});
    return next;
  }
  start() {
    this.data.transaction(() => {
      this.data.run("UPDATE batches SET control_state='paused' WHERE finished_at IS NULL AND control_state IN ('running','waiting')");
      this.data.run("UPDATE tasks SET status='paused' WHERE platform='doubao' AND deleted_at IS NULL AND status IN ('running','waiting_login','waiting_verification','uncertain')");
      this.data.run("UPDATE task_attempts SET outcome='interrupted',finished_at=? WHERE finished_at IS NULL AND task_id IN (SELECT id FROM tasks WHERE platform='doubao')",stamp());
    });
    const tick = () => { try { this.tick(); } catch (error) { this.data.event("error",String(error)); } };
    tick();
    this.timer = setInterval(tick,5000);
  }
  tick(now = Date.now()) {
    const missed = this.lastTick === null || now - this.lastTick > 30000;
    this.data.transaction(() => {
      const libraries = this.data.rows<Library>("SELECT * FROM libraries WHERE deleted_at IS NULL AND schedule IS NOT NULL ORDER BY id");
      const due: { library: Library; time: number }[] = [];
      for (const library of libraries) {
        const plan = JSON.parse(library.schedule!) as Plan;
        if (!plan.enabled) continue;
        for (const time of slotsBetween(plan,library.cursor ?? now,now)) due.push({ library,time });
        this.data.run("UPDATE libraries SET cursor=MAX(COALESCE(cursor,?),?) WHERE id=?",now,now,library.id);
      }
      due.sort((a,b) => a.time - b.time || a.library.id - b.library.id);
      for (const {library,time} of due) {
        const planned = stamp(time);
        const created = this.data.run("INSERT OR IGNORE INTO schedule_slots(library_id,library_name,planned_at,state) VALUES(?,?,?,?)",
          library.id,library.name,planned,missed ? "missed" : "queued");
        if (!created.changes || missed) continue;
        const id = Number(created.lastInsertRowid);
        if (!this.libraries.list(library.id).some(q => q.enabled)) {
          this.data.run("UPDATE schedule_slots SET state='missed',reason=? WHERE id=?","没有启用的问题",id);
          continue;
        }
        const batch = this.create(library.id,undefined,"schedule",planned,now);
        this.data.run("UPDATE schedule_slots SET batch_id=? WHERE id=?",batch,id);
      }
    });
    this.lastTick = now;
    this.kick();
  }
  create(library: number, ids?: number[], trigger = "manual", planned?: string, now = Date.now()) {
    return this.data.transaction(() => {
      const lib = this.libraries.get(library);
      const list = this.libraries.list(library);
      const questions = list.filter(q => q.enabled && (!ids || ids.includes(q.id)));
      if (ids && questions.length !== new Set(ids).size) throw new Error("部分问题不存在或未启用");
      if (!questions.length) throw new Error("没有启用的问题");
      const version = this.data.snapshot(library,list.map(q => ({id:q.id,text:q.text,enabled:!!q.enabled,version:q.version})),stamp(now));
      const batch = Number(this.data.run("INSERT INTO batches(trigger,scheduled_at,created_at,control_state,library_id,library_name,queued_at,version_id,selected_count) VALUES(?,?,?,?,?,?,?,?,?)",
        trigger,planned ?? null,stamp(now),trigger === "manual" ? "draft" : "queued",library,lib.name,trigger === "manual" ? null : stamp(now),version,questions.length).lastInsertRowid);
      for (const q of questions) this.data.run("INSERT INTO tasks(batch_id,question_id,question_text,question_version,group_name,platform) VALUES(?,?,?,?,?,'doubao')",batch,q.id,q.text,q.version,lib.name);
      return batch;
    });
  }
  missed() {
    return this.data.rows<Slot>(`SELECT s.*, CASE WHEN l.deleted_at IS NOT NULL THEN '问题库已删除'
      WHEN NOT EXISTS(SELECT 1 FROM questions q WHERE q.library_id=l.id AND q.deleted_at IS NULL AND q.enabled=1) THEN '没有启用的问题' END AS reason
      FROM schedule_slots s JOIN libraries l ON l.id=s.library_id WHERE s.state IN ('missed','retrieved') ORDER BY s.planned_at DESC,s.id DESC`);
  }
  replay(ids: number[]) {
    const result = this.data.transaction(() => {
      const batches: number[] = [], skipped: number[] = [];
      for (const slot of this.missed().filter(s => ids.includes(s.id)).reverse()) {
        if (slot.batch_id !== null) { batches.push(slot.batch_id); continue; }
        const lib = this.data.one<Library>("SELECT * FROM libraries WHERE id=?",slot.library_id);
        if (!lib || lib.deleted_at || !this.libraries.list(slot.library_id).some(q => q.enabled)) { skipped.push(slot.id); continue; }
        const id = this.create(slot.library_id,undefined,"missed",slot.planned_at);
        this.data.run("UPDATE schedule_slots SET state='retrieved',batch_id=?,reason=NULL WHERE id=?",id,slot.id);
        batches.push(id);
      }
      return { batches, skipped };
    });
    this.kick();
    return result;
  }
  action(id: number, action: "start" | "pause" | "resume" | "cancel") {
    return this.serialize(async () => {
      const batch = this.data.one<Batch>("SELECT * FROM batches WHERE id=?",id);
      if (!batch || !this.data.taskRows(id).length) throw new Error("批次不存在");
      const allowed = { start: ["draft"], pause: ["running","queued"], resume: ["paused","waiting"], cancel: ["draft","queued","paused","running","waiting"] };
      if (!allowed[action].includes(batch.control_state)) throw new Error("当前批次状态无法执行该操作");
      if (action === "resume" && batch.control_state === "waiting" && await this.collector.check() !== "ready")
        throw new Error("请先在豆包窗口完成登录或验证");
      if (action === "pause" || action === "cancel") await this.abort(id);
      this.data.transaction(() => {
        if (action === "pause") {
          if (batch.control_state === "running") this.held = id;
          this.data.run("UPDATE batches SET control_state='paused' WHERE id=? AND finished_at IS NULL",id);
        } else if (action === "cancel") {
          this.data.run(`UPDATE tasks SET status='cancelled',finished_at=? WHERE batch_id=? AND platform='doubao' AND deleted_at IS NULL AND status NOT IN (${terminal})`,stamp(),id);
          this.data.run("UPDATE batches SET control_state='cancelled',finished_at=? WHERE id=?",stamp(),id);
        } else {
          this.data.run("UPDATE batches SET control_state='queued',queued_at=? WHERE id=?",stamp(),id);
          this.data.run("UPDATE tasks SET status='paused' WHERE batch_id=? AND platform='doubao' AND status IN ('waiting_login','waiting_verification')",id);
        }
      });
      if (action !== "pause" && this.held === id) this.held = null;
      this.kick();
    });
  }
  remove(ids: number[]) {
    return this.serialize(async () => {
      const rows = this.data.taskRows().filter(t => ids.includes(t.id));
      if (rows.length !== new Set(ids).size) throw new Error("部分任务已不存在，请刷新列表");
      if (this.current && ids.includes(this.current.id)) await this.abort(this.current.batch);
      this.data.transaction(() => {
        for (const t of rows) {
          this.data.run("DELETE FROM task_attempts WHERE task_id=?",t.id);
          this.data.run("DELETE FROM baseline_reviews WHERE task_id=?",t.id);
          this.data.run(`UPDATE tasks SET deleted_at=?,status='cancelled',answer=NULL,answer_html=NULL,sources='[]',mode=NULL,
            source_status=NULL,environment=NULL,pending_environment=NULL,recapture_method=NULL,model=NULL,conversation_url=NULL,repair_url=NULL,diagnostic=NULL,error=NULL WHERE id=?`,stamp(),t.id);
          this.finish(t.batch_id);
          this.data.run(`UPDATE batches SET control_state='running' WHERE id=? AND control_state='waiting'
            AND NOT EXISTS(SELECT 1 FROM tasks WHERE batch_id=? AND deleted_at IS NULL AND platform='doubao'
              AND status IN ('waiting_login','waiting_verification'))`,t.batch_id,t.batch_id);
          if (this.held === t.batch_id && !this.data.taskRows(t.batch_id).some(row => !["succeeded","partial","failed","skipped","cancelled"].includes(row.status))) this.held = null;
        }
      });
      this.kick();
    });
  }
  repair() {
    return this.serialize(() => {
      const count = this.data.transaction(() => {
        const ids = this.data.rows<{ id: number; batch_id: number }>(`SELECT id,batch_id FROM tasks
          WHERE platform='doubao' AND deleted_at IS NULL AND status IN ('partial','failed','skipped') ORDER BY id`);
        for (const row of ids) {
          this.data.run("UPDATE tasks SET status='pending',automatic_retries=0,repair=1,repair_url=conversation_url,repair_replace=0 WHERE id=?",row.id);
          this.data.run("UPDATE batches SET control_state='queued',queued_at=?,finished_at=NULL WHERE id=? AND control_state IN ('completed','cancelled')",stamp(),row.batch_id);
        }
        return ids.length;
      });
      this.kick();
      return count;
    });
  }
  async browserAction(action: "login" | "test", question?: string) {
    if (this.current || this.exclusive) throw new Error("豆包正在采集，请先暂停或等待完成");
    this.exclusive = true;
    try {
      if (action === "login") return await this.collector.login();
      const controller = new AbortController();
      try {
        return await this.bounded(this.collector.fresh(question!,controller.signal,() => {}),controller);
      } catch (error) {
        if (error instanceof Error && error.message === "采集等待超时") {
          controller.abort(error);
          await this.collector.interrupt().catch(() => {});
        }
        throw error;
      }
    } finally {
      this.exclusive = false;
      this.kick();
    }
  }
  private async bounded<T>(operation: Promise<T>, controller: AbortController) {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([operation,new Promise<never>((_,reject) => {
        abort = () => reject(controller.signal.reason);
        controller.signal.addEventListener("abort",abort,{once:true});
        if (controller.signal.aborted) abort();
        timeout = setTimeout(() => reject(new Error("采集等待超时")),300000);
      })]);
    } finally {
      clearTimeout(timeout);
      if (abort) controller.signal.removeEventListener("abort",abort);
    }
  }
  private async abort(batch: number) {
    if (this.current?.batch !== batch) return;
    this.current.controller.abort("interrupted");
    await this.collector.interrupt().catch(() => {});
    await this.cycle;
  }
  private finish(batch: number) {
    this.data.run(`UPDATE batches SET control_state='completed',finished_at=? WHERE id=? AND finished_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM tasks WHERE batch_id=? AND platform='doubao' AND deleted_at IS NULL AND status NOT IN (${terminal}))`,stamp(),batch,batch);
  }
  kick() {
    if (this.cycle || this.exclusive || this.stopped || this.held !== null) return;
    if (this.data.one("SELECT id FROM batches WHERE control_state='waiting' LIMIT 1")) return;
    const batch = this.data.one<Batch>(`SELECT b.* FROM batches b WHERE control_state IN ('running','queued')
      AND EXISTS(SELECT 1 FROM tasks t WHERE t.batch_id=b.id AND t.platform='doubao' AND t.deleted_at IS NULL AND t.status IN ('pending','paused'))
      ORDER BY CASE WHEN control_state='running' THEN 0 ELSE 1 END,
      CASE WHEN trigger='schedule' AND actual_at IS NULL THEN scheduled_at ELSE COALESCE(queued_at,created_at) END,
      library_id,b.id LIMIT 1`);
    if (!batch) return;
    const task = this.data.taskRows(batch.id).reverse().filter(t => ["paused","pending"].includes(t.status))
      .sort((a,b) => Number(b.status === "paused") - Number(a.status === "paused"))[0];
    const controller = new AbortController();
    this.current = { id: task.id, batch: batch.id, controller };
    this.cycle = this.run(task,controller).catch(e => { this.data.event("error",String(e)); }).finally(() => {
      this.current = null;
      this.cycle = undefined;
      if (!controller.signal.aborted) setImmediate(() => this.kick());
    });
  }
  private async run(task: ReturnType<Data["taskRows"]>[number], controller: AbortController) {
    const deadline = AbortSignal.timeout(300000);
    const signal = AbortSignal.any([controller.signal,deadline]);
    this.data.run("UPDATE batches SET control_state='running',actual_at=COALESCE(actual_at,?) WHERE id=?",stamp(),task.batch_id);
    this.data.patchTask(task.id,{ status: "running", attempts: task.attempts + 1 });
    const extra = this.data.one<Repair>("SELECT repair,repair_url,repair_replace,pending_environment FROM tasks WHERE id=?",task.id)!;
    const attempt = this.data.beginAttempt(task.id,extra.repair ? "repair" : "capture");
    const oldUrl = extra.repair ? extra.repair_url : task.conversation_url;
    const matchesSaved = !!task.answer && !extra.repair_replace && task.phase === "completed";
    let got: Capture | undefined;
    const pending = extra.pending_environment ? JSON.parse(extra.pending_environment) as PendingEnvironment : null;
    let restored = false;
    let error = "信源采集不完整";
    try {
      got = await this.bounded((async () => {
        if (oldUrl) {
          try {
            const result = await this.collector.restore(task,oldUrl,signal,matchesSaved);
            restored = true;
            if (!matchesSaved && pending?.url === oldUrl) {
              result.environment = pending.environment;
              result.model = result.environment.modelName;
            }
            return result;
          } catch (e) {
            signal.throwIfAborted();
            if (e instanceof CollectorError && ["login","verification"].includes(e.kind)) throw e;
          }
        }
        let submittedEnvironment: CaptureEnvironment | undefined;
        return this.collector.fresh(task.question_text,signal,(phase,url,environment) => {
          if (signal.aborted) return;
          if (!task.answer) this.data.patchTask(task.id,{ phase });
          if (phase === "submitting") submittedEnvironment = environment;
          if (!url || !/^https:\/\/www\.doubao\.com\/chat\/.+/.test(url) || !["submitted","extracting"].includes(phase)) return;
          const submitted = submittedEnvironment ? JSON.stringify({url,environment:submittedEnvironment}) : null;
          if (extra.repair) this.data.run("UPDATE tasks SET repair_url=?,repair_replace=1,pending_environment=? WHERE id=?",url,submitted,task.id);
          else if (!task.answer) this.data.run("UPDATE tasks SET conversation_url=?,pending_environment=? WHERE id=?",url,submitted,task.id);
        });
      })(),controller);
    } catch (e) {
      const access = e instanceof CollectorError && (e.kind === "login" || e.kind === "verification") ? e.kind : null;
      error = e instanceof Error ? e.message : String(e);
      if (controller.signal.aborted) {
        this.data.patchTask(task.id,{ status:"paused" });
        this.data.endAttempt(attempt,"interrupted",this.data.task(task.id)!);
        return;
      }
      if (access) {
        this.collector.state = access;
        this.data.transaction(() => {
          this.data.patchTask(task.id,{ status: access === "login" ? "waiting_login" : "waiting_verification", error });
          this.data.run("UPDATE batches SET control_state='waiting' WHERE id=?",task.batch_id);
          this.data.endAttempt(attempt,"waiting",this.data.task(task.id)!,error);
        });
        return;
      }
      if (deadline.aborted || error === "采集等待超时") {
        error = "采集等待超时";
        await this.collector.interrupt().catch(() => {});
      }
      if (e instanceof CollectorError && e.partial?.answer && !task.answer) {
        const partial = e.partial;
        this.data.transaction(() => {
          this.data.patchTask(task.id,{ answer:partial.answer,conversation_url:partial.conversationUrl,
            mode:partial.mode,model:partial.model,started_at:partial.startedAt });
          if (partial.environment) this.data.run("UPDATE tasks SET environment=? WHERE id=?",JSON.stringify(partial.environment),task.id);
        });
      }
    }
    if (controller.signal.aborted) {
      this.data.patchTask(task.id,{ status:"paused" });
      this.data.endAttempt(attempt,"interrupted",this.data.task(task.id)!);
      return;
    }
    this.data.transaction(() => {
      const complete = got && got.sourceStatus !== "failed";
      const retry = (task.automatic_retries ?? 0) < 3;
      if (got && (complete || !task.answer || (restored && matchesSaved))) {
        if (!complete && task.answer) {
          got.sources = [...new Map([...task.sources,...got.sources].map(s => [JSON.stringify([s.kind,s.url,s.url ? "" : s.order]),s])).values()];
        }
        const original = restored && matchesSaved;
        this.data.completeTask(task.id,original ? { ...got, answer:task.answer!, html:task.answer_html ?? got.html,
          startedAt:task.started_at ?? got.startedAt, finishedAt:task.finished_at ?? got.finishedAt, model:task.model } : got);
        if (!original && (!restored || extra.repair_replace || got.environment)) this.data.run("UPDATE tasks SET environment=? WHERE id=?",
          got.environment ? JSON.stringify(got.environment) : null,task.id);
        if (extra.repair) this.data.run("UPDATE tasks SET recaptured_at=?,recapture_method=? WHERE id=?",
          stamp(),restored && !extra.repair_replace ? "original_conversation" : "new_answer",task.id);
      }
      if (complete) {
        this.data.run("UPDATE tasks SET repair=0,repair_url=NULL,repair_replace=0,pending_environment=NULL WHERE id=?",task.id);
      } else {
        const saved = this.data.task(task.id)!;
        this.data.patchTask(task.id,{ status:retry ? "paused" : saved.answer ? "partial" : "failed",
          error:got?.mode.sourceEvidence?.issue ?? got?.mode.sourceEvidence?.groups?.find(g => g.issue)?.issue ?? error, automatic_retries:(task.automatic_retries ?? 0) + (retry ? 1 : 0),
          finished_at:retry ? null : stamp() });
        if (!retry) this.data.run("UPDATE tasks SET repair=0,repair_url=NULL,repair_replace=0,pending_environment=NULL WHERE id=?",task.id);
      }
      this.data.endAttempt(attempt,complete ? "succeeded" : retry ? "retry" : "failed",this.data.task(task.id)!,complete ? undefined : error);
      this.finish(task.batch_id);
    });
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    if (this.current) await this.abort(this.current.batch);
    await this.collector.close();
  }
}
