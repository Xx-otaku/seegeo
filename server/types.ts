export const platformIds = ["doubao", "deepseek", "yuanbao"] as const;
export type Platform = (typeof platformIds)[number];
export const platformNames: Record<Platform, string> = {
  doubao: "豆包",
  deepseek: "DeepSeek",
  yuanbao: "腾讯元宝",
};
export type TaskStatus =
  | "skipped"
  | "paused"
  | "pending"
  | "running"
  | "waiting_login"
  | "waiting_verification"
  | "uncertain"
  | "succeeded"
  | "partial"
  | "failed"
  | "cancelled";
export type SourceStatus = "extracted" | "none" | "failed";
export interface SearchGroupEvidence {
  group: number;
  keywords: string[];
  reported: number;
  visible: number;
  resolved: number;
  missing: { position: number; title: string; site?: string; keywords?: string[] }[];
  issue?: string;
}
export interface SourceEvidence {
  reported: number;
  visible: number;
  citations: "none" | "present" | "unresolved";
  groups?: SearchGroupEvidence[];
  tools?: string[];
  issue?: string;
}
export interface Source {
  kind: "citation" | "search";
  url: string;
  title: string;
  site: string;
  order: number;
  snippet: string;
  marker?: string;
  issue?: string;
  presentation?: "card" | "inline-link";
  passage?: string;
  searchMatches?: { group: number; keywords: string[]; position: number; title: string }[];
}
export interface Capture {
  environment?: import("./environment.js").CaptureEnvironment;
  answer: string;
  html: string;
  sources: Source[];
  sourceStatus: SourceStatus;
  model: string | null;
  mode: {
    search: "enabled" | "auto";
    thinking: false;
    searchTriggered: boolean | null;
    sourceEvidence?: SourceEvidence;
  };
  conversationUrl: string;
  startedAt: string;
  finishedAt: string;
}
export interface Question {
  position?: number | null;
  id: number;
  text: string;
  group_name: string;
  enabled: number;
  version: number;
  created_at: string;
  updated_at: string;
}
export interface Task {
  run_number?:number;
  id: number;
  batch_id: number;
  question_id: number;
  question_text: string;
  question_version: number;
  group_name: string;
  platform: Platform;
  status: TaskStatus;
  attempts: number;
  phase: string;
  answer: string | null;
  answer_html: string | null;
  sources: Source[];
  source_status: SourceStatus | null;
  model: string | null;
  mode: Capture["mode"] | null;
  conversation_url: string | null;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
  diagnostic: string | null;
  can_delete?: boolean;
  retry_deadline_at?: string | null;
  automatic_retries?: number;
  interruption_reason: string | null;
  interrupted_at: string | null;
}
export interface Schedule {
  enabled: boolean;
  frequency: "weekly" | "daily";
  weekday: number;
  hour: number;
  minute: number;
  timezone: "Asia/Shanghai";
  lastSlot: string | null;
}
export class CollectorError extends Error {
  constructor(
    message: string,
    public kind:
      | "login"
      | "verification"
      | "mode"
      | "timeout"
      | "selector"
      | "network"
      | "uncertain"
      | "cancelled",
    public submitted = false,
    public partial?: Partial<Capture>,
  ) {
    super(message);
  }
}
