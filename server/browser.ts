import { chromium, type BrowserContext, type Page } from "playwright";
import { join } from "node:path";
import { dataDir, prepareDataDir } from "./config.js";
import { type Platform } from "./types.js";
export const platformUrls: Record<Platform, string> = {
  doubao: "https://www.doubao.com/chat/",
  deepseek: "https://chat.deepseek.com/",
  yuanbao: "https://yuanbao.tencent.com/chat/",
};
type Launch = typeof chromium.launchPersistentContext;

export class BrowserPool {
  private contexts = new Map<Platform, BrowserContext>();
  private operations: Promise<unknown> = Promise.resolve();

  constructor(private launch: Launch = chromium.launchPersistentContext.bind(chromium)) {}

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const current = this.operations.then(action);
    this.operations = current.catch(() => {});
    return current;
  }

  page(platform: Platform): Promise<Page> {
    return this.serialize(() => this.ensurePage(platform));
  }

  private async ensurePage(platform: Platform): Promise<Page> {
    prepareDataDir();
    let context = this.contexts.get(platform);
    if (!context) {
      context = await this.launch(
        join(dataDir, "profiles", platform),
        {
          channel: "chrome",
          headless: false,
          viewport: { width: 1280, height: 900 },
          locale: "zh-CN",
          timezoneId: "Asia/Shanghai",
          acceptDownloads: false,
          args: [
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows",
          ],
        },
      );
      this.contexts.set(platform, context);
      context.on("close", () => {
        if (this.contexts.get(platform) === context) this.contexts.delete(platform);
      });
    }
    return context.pages()[0] ?? await context.newPage();
  }

  login(platform: Platform, url = platformUrls[platform], keepPage = false) {
    return this.serialize(async () => {
      const page = await this.ensurePage(platform);
      if (!keepPage || page.url() === "about:blank") {
        await page.goto(url, {waitUntil:"domcontentloaded",timeout:60000});
      }
      await page.bringToFront();
      return page;
    });
  }
  interrupt(page: Page) {
    return this.serialize(async () => {
      if (!page.isClosed()) await page.goto("about:blank", { waitUntil: "commit", timeout: 5000 });
    });
  }
  async open(platform: Platform, url: string) {
    const home = await this.page(platform);
    const tab = await home.context().newPage();
    await tab.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await tab.bringToFront();
  }
  async close() {
    await this.serialize(async () => {
      await Promise.allSettled([...this.contexts.values()].map(context => context.close()));
      this.contexts.clear();
    });
  }
}
