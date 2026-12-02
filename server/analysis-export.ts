import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import type { analysisScope } from "./data.js";
import { dataDir } from "./config.js";

export const analysisFilename = "seegeo-results-analysis.xlsx";
const retention = 60 * 60 * 1000;
const runtime = fileURLToPath(new URL("../.runtime/analysis/", import.meta.url));
const python = join(runtime, "bin", "python");
const script = fileURLToPath(new URL("../analysis/geo_process.py", import.meta.url));

type Credentials = { deepseekKey: string; dashscopeKey: string; endpoint: string };
type Brand = { targetBrand: string; aliases: string[] };
type StoredSettings = Partial<Credentials & Brand>;
type Status = "running" | "ready" | "failed";
type Progress = { phase: "analyzing" | "writing"; completed: number; total: number };
type Job = { id: string; status: Status; progress: Progress; folder?: string; error?: string; timer?: NodeJS.Timeout };
type Records = ReturnType<typeof analysisScope>;
type Processor = {
  ready: () => boolean;
  run: (input: string, output: string, cache: string, credentials: Credentials, brand: Brand, signal: AbortSignal, progress: (event: Progress) => void) => Promise<void>;
};

export function analysisError(statusCode: number, message: string) {
  return Object.assign(new Error(message), {statusCode});
}

function validEndpoint(value: string) {
  return /^https:\/\/[a-z0-9][a-z0-9.-]*\.maas\.aliyuncs\.com\/compatible-mode\/v1\/systemone$/.test(value);
}

const processor: Processor = {
  ready() {
    try {
      accessSync(python, constants.X_OK);
      accessSync(join(runtime, "ready"), constants.R_OK);
      return true;
    } catch {
      return false;
    }
  },
  run(input, output, cache, credentials, brand, signal, progress) {
    return new Promise((resolve, reject) => {
      const args = [script, input, "--seegeo-json", "--progress-json", "--output", output, "--target-brand=" + brand.targetBrand,
        ...brand.aliases.map(alias => "--alias=" + alias)];
      const child = spawn(python, args, {signal, stdio:["ignore","pipe","pipe"], env:{
        ...process.env, PYTHONUTF8:"1", DEEPSEEK_API_KEY:credentials.deepseekKey,
        DASHSCOPE_API_KEY:credentials.dashscopeKey, BAILIAN_DECISION_ENDPOINT:credentials.endpoint,
        GEO_ANALYSIS_CACHE:cache,
      }});
      createInterface({input:child.stdout}).on("line", line => {
        if (!line.startsWith("{") || line.length > 256) return;
        try {
          const event = JSON.parse(line) as Progress;
          if ((event.phase === "analyzing" || event.phase === "writing") &&
              Number.isSafeInteger(event.completed) && Number.isSafeInteger(event.total)) progress(event);
        } catch { /* Standard output also carries CLI messages. */ }
      });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
      let spawnFailed = false;
      child.once("error", () => { spawnFailed = true; });
      child.once("close", code => {
        if (code === 0 && !spawnFailed) return resolve();
        const http = /处理失败：(DeepSeek|百炼) HTTP (\d{3})，/.exec(stderr);
        const message = http ? `${http[1]} HTTP ${http[2]}，请检查 API Key、额度和模型权限。`
          : spawnFailed || stderr.includes("ModuleNotFoundError")
            ? "分析环境无法启动，请重新运行 Setup.command。"
            : /处理失败：(.*超过 Excel 行数上限，请缩小导出范围。)/.exec(stderr)?.[1] ?? "分析表生成失败，请重试。";
        reject(analysisError(422, message));
      });
    });
  },
};

export class AnalysisExport {
  private jobs = new Map<string, Job>();
  private active?: { controller: AbortController; completion: Promise<void> };
  private readonly settingsPath: string;

  constructor(private readonly folder = join(dataDir,"analysis"), private readonly worker = processor) {
    this.settingsPath = join(folder, "settings.json");
  }

  private readSettings(): StoredSettings {
    try {
      return JSON.parse(readFileSync(this.settingsPath,"utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw analysisError(500, "无法读取本机分析设置。");
    }
  }

  private writeSettings(settings: StoredSettings) {
    const temporary = join(this.folder, randomUUID() + ".tmp");
    try {
      mkdirSync(this.folder, {recursive:true, mode:0o700});
      writeFileSync(temporary, JSON.stringify(settings), {mode:0o600, flag:"wx"});
      renameSync(temporary, this.settingsPath);
    } catch {
      throw analysisError(500, "无法保存本机分析设置。");
    } finally {
      try { rmSync(temporary, {force:true}); } catch { /* Preserve the settings error. */ }
    }
  }

  settings() {
    const {deepseekKey, dashscopeKey, endpoint, targetBrand, aliases} = this.readSettings();
    return { configured:!!(deepseekKey && dashscopeKey && endpoint), ready:this.worker.ready(),
      endpoint:endpoint ?? "", targetBrand:targetBrand ?? "", aliases:aliases ?? [] };
  }

  saveCredentials(input: Credentials) {
    const original = this.readSettings();
    const deepseekKey = input.deepseekKey || original.deepseekKey;
    const dashscopeKey = input.dashscopeKey || original.dashscopeKey;
    if (!deepseekKey || !dashscopeKey) throw analysisError(400, "请填写 DeepSeek 和百炼 API Key。");
    if (!validEndpoint(input.endpoint)) throw analysisError(400, "请填写百炼工作空间的完整 HTTPS System One 地址。");
    this.writeSettings({...original,deepseekKey,dashscopeKey,endpoint:input.endpoint});
    return this.settings();
  }

  start(records: Records, brand: Brand, publicationLinks: string[] = []) {
    if (this.active) throw analysisError(409, "已有分析任务正在处理，请等待完成。");
    if (!records.length) throw analysisError(400, "这个范围没有可导出的采集记录。");
    if (!this.worker.ready()) throw analysisError(503, "分析环境未就绪，请运行 Setup.command。");
    const settings = this.readSettings();
    const {deepseekKey, dashscopeKey, endpoint} = settings;
    if (!deepseekKey || !dashscopeKey || !endpoint) throw analysisError(400, "请先配置分析服务凭证。");
    this.writeSettings({...settings,...brand});
    const job: Job = {id:randomUUID(), status:"running", progress:{phase:"analyzing",completed:0,total:records.length}};
    this.jobs.set(job.id,job);
    const controller = new AbortController();
    const completion = this.run(job, records, {deepseekKey,dashscopeKey,endpoint}, brand, controller.signal, publicationLinks);
    this.active = {controller,completion};
    return {id:job.id,status:job.status,progress:job.progress};
  }

  private async run(job: Job, records: Records, credentials: Credentials, brand: Brand, signal: AbortSignal, publicationLinks: string[]) {
    try {
      job.folder = await mkdtemp(join(this.folder,"job-"));
      const input = join(job.folder,"source.json");
      const output = join(job.folder,analysisFilename);
      try {
        await writeFile(input, JSON.stringify({schemaVersion:5,records,publicationLinks}), {mode:0o600});
        signal.throwIfAborted();
        await this.worker.run(input,output,join(this.folder,"cache.sqlite3"),credentials,brand,signal,event => {
          if (event.total === records.length && event.completed >= job.progress.completed &&
              event.completed <= event.total && (job.progress.phase !== "writing" || event.phase === "writing")) {
            job.progress = event;
          }
        });
        if (!(await stat(output)).size) throw new Error("Empty workbook");
      } finally {
        await rm(input,{force:true});
      }
      job.progress = {phase:"writing",completed:records.length,total:records.length};
      job.status = "ready";
    } catch (error) {
      job.status = "failed";
      job.error = (error as {statusCode?:number}).statusCode === 422
        ? (error as Error).message : "分析表生成失败，请重试。";
    } finally {
      this.active = undefined;
      job.timer = setTimeout(() => {
        void this.remove(job);
      },retention).unref();
    }
  }

  private async remove(job: Job) {
    this.jobs.delete(job.id);
    clearTimeout(job.timer);
    if (job.folder) await rm(job.folder,{recursive:true,force:true}).catch(() => {});
  }

  status(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw analysisError(404, "分析任务不存在或下载已过期。");
    return {id,status:job.status,progress:job.progress,error:job.error};
  }

  async download(id: string) {
    const job = this.jobs.get(id);
    this.status(id);
    if (job?.status !== "ready" || !job.folder) throw analysisError(409, "分析文件尚不可下载。");
    const file = await open(join(job.folder,analysisFilename),"r").catch(() => {
      throw analysisError(404, "分析文件已过期。");
    });
    return file.createReadStream();
  }

  async close() {
    const active = this.active;
    active?.controller.abort();
    await active?.completion;
    await Promise.all([...this.jobs.values()].map(job => this.remove(job)));
  }
}
