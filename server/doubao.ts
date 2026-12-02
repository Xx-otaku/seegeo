import { BrowserPool, platformUrls } from "./browser.js";
import { checkAccess, collect, isDoubaoLoggedOut, readArchivedDoubaoSources, recoverExisting, selectors } from "./collector.js";
import { CollectorError, type Capture, type Task } from "./types.js";
import type { Page } from "playwright";

import { observeEnvironment, type CaptureEnvironment } from "./environment.js";

export type Progress = (phase: string, url?: string, environment?: CaptureEnvironment) => void;
export const defaultMode: Capture["mode"] = { search: "auto", thinking: false, searchTriggered: null };
const platform = "doubao";
const home = platformUrls[platform];

export class Doubao {
  private page?: Page;
  state = "unknown";
  constructor(private browser = new BrowserPool(), private networkEnabled = () => false) {}

  async login() {
    const current = this.page;
    if (this.state === "verification" && current && !current.isClosed()) {
      await current.bringToFront();
      return this.state;
    }
    const keepPage = current && !current.isClosed() && !isDoubaoLoggedOut(new URL(current.url()));
    this.page = await this.browser.login(platform, home, keepPage);
    for (let round = 0; round < 8; round++) {
      const status = await this.check();
      if (status !== "unknown") return status;
      await new Promise(resolve => setTimeout(resolve,500));
    }
    return this.state;
  }
  async check() {
    if (!this.page || this.page.isClosed()) return this.state = "unknown";
    try {
      await checkAccess(this.page);
      return this.state = await this.page.locator(selectors.doubao.input).first().isVisible().catch(() => false)
        ? "ready" : "unknown";
    } catch (error) {
      if (error instanceof CollectorError) {
        this.rememberAccess(error);
        return this.state = error.kind;
      }
      throw error;
    }
  }
  async fresh(question: string, signal: AbortSignal, progress: Progress): Promise<Capture> {
    const page = await this.getPage(signal);
    let environment: CaptureEnvironment | undefined;
    return collect(page, platform, question, phase => {
      if (!signal.aborted) progress(phase, page.url(), phase === "submitting" ? environment : undefined);
    }, signal, { allowAutoSearch: true, timeoutMs: 120000, beforeSubmit: async () => {
      environment = await observeEnvironment(page,signal,this.networkEnabled());
    } }).then(result => {
      this.state = "ready";
      return { ...result, model:environment?.modelName ?? result.model, environment };
    }).catch(error => {
      if (error instanceof CollectorError) {
        this.rememberAccess(error);
        if (error.partial && environment) {
          error.partial.environment = environment;
          error.partial.model = environment.modelName;
        }
      }
      throw error;
    });
  }
  async restore(task: Task, url: string, signal: AbortSignal, matchAnswer: boolean): Promise<Capture> {
    const target = new URL(url);
    if (target.origin !== new URL(home).origin || isDoubaoLoggedOut(target) || !/^\/chat\/.+/.test(target.pathname))
      throw new Error("没有可用的豆包原会话");
    const page = await this.getPage(signal);
    try {
      await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: 30000 });
      signal.throwIfAborted();
      await checkAccess(page);
      if (matchAnswer && task.answer) {
        const got = await readArchivedDoubaoSources(page, { ...task, conversation_url: url });
        return {
          answer: got.answer, html: got.html, conversationUrl: url, model: task.model,
          startedAt: task.started_at ?? new Date().toISOString(), finishedAt: new Date().toISOString(),
          mode: { ...(task.mode ?? defaultMode), searchTriggered: got.searched, sourceEvidence: got.evidence },
          sources: got.sources, sourceStatus: got.status,
        };
      }
      return await recoverExisting(page, platform,task.question_text,task.mode ?? defaultMode,task.model,task.started_at ?? undefined,signal,120000);
    } catch (error) {
      if (error instanceof CollectorError) this.rememberAccess(error);
      throw error;
    }
  }

  private rememberAccess(error: CollectorError) {
    if (error.kind === "login" || error.kind === "verification") this.state = error.kind;
  }

  private async getPage(signal: AbortSignal) {
    signal.throwIfAborted();
    const page = await this.browser.page(platform);
    if (signal.aborted) {
      await this.browser.interrupt(page).catch(() => {});
      signal.throwIfAborted();
    }
    this.page = page;
    return page;
  }
  async interrupt() {
    if (this.page) await this.browser.interrupt(this.page);
  }
  async close() {
    await this.browser.close();
  }
}
