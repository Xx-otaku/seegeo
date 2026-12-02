import { type Batch, type Data, type Library } from "./data.js";
import { type Libraries } from "./libraries.js";
import { CollectorError, type Capture } from "./types.js";
import type { CaptureEnvironment } from "./environment.js";
import { type Doubao } from "./doubao.js";

import { TaskRules, type TaskSetup } from "./task-rules.js";
const stamp = (time = Date.now()) => new Date(time).toISOString();
const terminal = "'succeeded','partial','failed','skipped','cancelled'";
type Collector = Pick<Doubao, "fresh" | "restore" | "interrupt" | "check" | "close" | "login" | "state">;
type PendingEnvironment = { url: string | null; environment: CaptureEnvironment };
type Repair = { repair: number; repair_url: string | null; repair_replace: number; pending_environment: string | null };

export class Queue {
  current: { id: number; batch: number; controller: AbortController } | null = null;
  private cycle?: Promise<void>;
  private lastTick: number | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private exclusive = false;
  private stopped = false;
  private held: number | null = null;
  private control: Promise<unknown> = Promise.resolve();
  readonly rules: TaskRules;
  constructor(private data: Data, private libraries: Libraries, readonly collector: Collector) {
    this.rules = new TaskRules(data,(setup,trigger,planned,now)=>this.createExecution(setup,trigger,planned,now));
  }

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
    this.rules.tick(now,missed);
    this.lastTick = now;
    this.kick();
  }
  create(library: number, ids?: number[]) {
    const lib = this.libraries.get(library);
    return this.createExecution({dataType:null,libraries:[{libraryId:library,questionSetType:lib.question_set_type,runs:1,questionIds:ids}]});
  }
  createExecution(setup: TaskSetup, trigger="manual", planned?:string, now=Date.now()) {
    return this.data.transaction(()=>{
      const manual = trigger==="manual";
      const prepared = setup.libraries.map(selection=>{
        const lib = this.data.one<Library>("SELECT * FROM libraries WHERE id=?",selection.libraryId);
        const list = lib && !lib.deleted_at ? this.libraries.list(lib.id) : [];
        const questions = list.filter(q=>q.enabled && (!selection.questionIds || selection.questionIds.includes(q.id)));
        if (selection.questionIds && questions.length!==new Set(selection.questionIds).size) throw new Error("部分问题不存在或未启用");
        const reason = !lib || lib.deleted_at ? "问题集已删除" : !questions.length ? "没有启用的问题" : null;
        if (manual && reason) throw new Error(reason);
        const version = list.length && lib ? this.data.snapshot(lib.id,list.map(q=>({id:q.id,text:q.text,enabled:!!q.enabled,version:q.version})),stamp(now)) : null;
        return {selection,lib,questions,version,reason,name:lib?.name ?? `问题集 #${selection.libraryId}`};
      });
      const single = prepared.length===1 ? prepared[0] : undefined;
      const count = prepared.reduce((n,group)=>n+group.questions.length,0);
      const batch = Number(this.data.run(`INSERT INTO batches(trigger,scheduled_at,created_at,control_state,library_id,library_name,
        queued_at,version_id,selected_count,question_set_type,data_type,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        trigger,planned??null,stamp(now),manual?"draft":count?"queued":"not_run",single?.lib?.id??null,
        prepared.map(group=>group.name).join("、"),manual?null:stamp(now),single?.version??null,count,
        single?.selection.questionSetType??null,setup.dataType,count?null:stamp(now)).lastInsertRowid);
      for (const group of prepared) {
        const membership = Number(this.data.run(`INSERT INTO task_libraries(batch_id,library_id,name,version_id,question_set_type,runs,selected_count,reason)
          VALUES(?,?,?,?,?,?,?,?)`,batch,group.lib?.id??null,group.name,group.version,group.selection.questionSetType,group.selection.runs,
          group.questions.length,group.reason).lastInsertRowid);
        for (const q of group.questions) {
          for (let run=1;run<=group.selection.runs;run++) this.data.run(`INSERT INTO tasks(batch_id,question_id,question_text,question_version,group_name,platform,run_number,task_library_id)
            VALUES(?,?,?,?,?,'doubao',?,?)`,batch,q.id,q.text,q.version,group.name,run,membership);
        }
      }
      return batch;
    });
  }
  missed() { return this.rules.missed(); }
  replay(ids: number[]) {
    const result = this.rules.replay(ids);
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
  removeExecutions(ids: number[]) {
    return this.serialize(async ()=>{
      const batches = this.data.batchRows().filter(batch=>ids.includes(batch.id));
      if (batches.length!==new Set(ids).size) throw new Error("部分任务已不存在，请刷新列表");
      if (this.current && ids.includes(this.current.batch)) await this.abort(this.current.batch);
      this.data.transaction(()=>{
        for (const batch of batches) {
          for (const row of this.data.taskRows(batch.id)) this.clearCapture(row.id);
          this.data.run("UPDATE batches SET deleted_at=?,control_state='cancelled',finished_at=COALESCE(finished_at,?) WHERE id=?",stamp(),stamp(),batch.id);
          this.data.run("UPDATE rule_slots SET state='deleted' WHERE batch_id=?",batch.id);
          if (this.held===batch.id) this.held=null;
        }
      });
      this.kick();
    });
  }
  private clearCapture(id: number) {
    this.data.run("DELETE FROM task_attempts WHERE task_id=?",id);
    this.data.run("DELETE FROM baseline_reviews WHERE task_id=?",id);
    this.data.run(`UPDATE tasks SET deleted_at=?,status='cancelled',answer=NULL,answer_html=NULL,sources='[]',mode=NULL,
      source_status=NULL,environment=NULL,pending_environment=NULL,recapture_method=NULL,model=NULL,conversation_url=NULL,repair_url=NULL,diagnostic=NULL,error=NULL WHERE id=?`,stamp(),id);
  }
  repair(taskIds?: number[]) {
    return this.serialize(() => {
      const filter = taskIds ? JSON.stringify(taskIds) : null;
      const count = this.data.transaction(() => {
        const ids = this.data.rows<{ id: number; batch_id: number }>(`SELECT id,batch_id FROM tasks
          WHERE platform='doubao' AND deleted_at IS NULL AND status IN ('partial','failed','skipped')
          AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY id`,
          filter,filter);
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
  private async presentVerification() {
    try {
      await this.collector.login();
    } catch {
      this.data.event("error","无法自动打开豆包验证窗口，请在采集页手动打开");
    }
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
        if (error instanceof CollectorError && error.kind === "verification") await this.presentVerification();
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
      b.id LIMIT 1`);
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
            if (e instanceof CollectorError && ["login","verification","timeout","network"].includes(e.kind)) throw e;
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
        if (access === "verification") await this.presentVerification();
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
      if (got && (complete || !task.answer || task.phase !== "completed" || (restored && matchesSaved))) {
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
