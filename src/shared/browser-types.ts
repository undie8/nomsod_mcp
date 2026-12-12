export interface BrowserSemanticTarget {
  selector?: string;
  text?: string;
  role?: string;
  label?: string;
  placeholder?: string;
  exact?: boolean;
  index?: number;
}

export interface BrowserNavigateParams {
  url: string;
  timeoutMs?: number;
}

export interface BrowserNavigateResult {
  ok: boolean;
  url: string;
  title: string;
}

export interface BrowserNewTabParams {
  url?: string;
  select?: boolean;
  timeoutMs?: number;
}

export interface BrowserNewTabResult {
  ok: boolean;
  targetId: string;
  url: string;
  title: string;
  selected: boolean;
}

export interface BrowserClickParams {
  selector?: string;
  target?: BrowserSemanticTarget;
  frame?: string | number;
  x?: number;
  y?: number;
  button?: "left" | "right" | "middle";
  clickCount?: number;
  synthetic?: boolean;
  timeoutMs?: number;
}

export interface BrowserClickResult {
  ok: boolean;
  selector: string;
  x?: number;
  y?: number;
  trusted?: boolean;
  healedRef?: boolean;
}

export interface BrowserTypeParams {
  selector?: string;
  target?: BrowserSemanticTarget;
  frame?: string | number;
  text: string;
  clearFirst?: boolean;
  pressEnter?: boolean;
  inputMode?: "auto" | "insertText" | "dom";
}

export interface BrowserTypeResult {
  ok: boolean;
  selector: string;
  textLength: number;
  pressedEnter?: boolean;
  inputMode?: "insertText" | "dom";
}

export interface BrowserConsoleLog {
  type: "log" | "warn" | "error" | "info";
  text: string;
  timestamp: number;
}

export type BrowserSnapshotMode = "compact" | "interactive" | "full";

export interface BrowserSnapshotParams {
  maxDepth?: number;
  selector?: string;
  frame?: string | number;
  textOnly?: boolean;
  maxChars?: number;
  mode?: BrowserSnapshotMode;
  diff?: boolean;
  query?: string;
  includeConsole?: boolean;
}

export interface BrowserSnapshotDiffStats {
  added: number;
  unchanged: number;
  total: number;
}

export interface BrowserSnapshotResult {
  url: string;
  title: string;
  mode?: BrowserSnapshotMode;
  htmlSnippet: string;
  textContent?: string;
  truncated?: boolean;
  totalChars?: number;
  selectorMatched?: boolean;
  refCount?: number;
  diffStats?: BrowserSnapshotDiffStats;
  consoleLogs?: BrowserConsoleLog[];
  consoleCount?: number;
  hasErrors: boolean;
  frame?: { id: string; name?: string; url: string };
}

export interface BrowserWaitParams {
  selector?: string;
  target?: BrowserSemanticTarget;
  text?: string;
  textGone?: string;
  urlContains?: string;
  hidden?: boolean;
  visible?: boolean;
  networkIdleMs?: number;
  timeoutMs?: number;
}

export interface BrowserWaitResult {
  ok: boolean;
  selector?: string;
  condition: string;
  elapsedMs: number;
}

export interface BrowserScrollParams {
  selector?: string;
  target?: BrowserSemanticTarget;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  deltaX?: number;
  deltaY?: number;
}

export interface BrowserScrollResult {
  ok: boolean;
  deltaX: number;
  deltaY: number;
}

export interface BrowserSelectParams {
  selector?: string;
  target?: BrowserSemanticTarget;
  value?: string;
  label?: string;
}

export interface BrowserSelectResult {
  ok: boolean;
  selector: string;
  value: string;
  label: string;
}

export interface BrowserScreenshotParams {
  fullPage?: boolean;
}

export interface BrowserScreenshotResult {
  base64: string;
  mimeType: "image/png";
  bytes: number;
  width?: number;
  height?: number;
}

export interface BrowserCloseResult {
  ok: boolean;
  message: string;
}

export type BrowserDialogAction = "inspect" | "accept" | "dismiss";

export interface BrowserDialogInfo {
  type: string;
  message: string;
  defaultPrompt?: string;
  url?: string;
  timestamp: number;
}

export interface BrowserDialogParams {
  action: BrowserDialogAction;
  promptText?: string;
}

export interface BrowserDialogResult {
  ok: boolean;
  action: BrowserDialogAction;
  present: boolean;
  dialog: BrowserDialogInfo | null;
}

export interface BrowserUploadFilesParams {
  selector?: string;
  target?: BrowserSemanticTarget;
  triggerSelector?: string;
  triggerTarget?: BrowserSemanticTarget;
  files: string[];
  timeoutMs?: number;
}

export interface BrowserUploadFilesResult {
  ok: boolean;
  selector: string;
  fileCount: number;
  viaFileChooser?: boolean;
}

export type BrowserStep =
  | { action: "navigate"; url: string; timeoutMs?: number }
  | {
      action: "click";
      selector?: string;
      target?: BrowserSemanticTarget;
      frame?: string | number;
      x?: number;
      y?: number;
      button?: "left" | "right" | "middle";
      clickCount?: number;
      synthetic?: boolean;
      timeoutMs?: number;
    }
  | {
      action: "clickAt";
      x: number;
      y: number;
      button?: "left" | "right" | "middle";
      clickCount?: number;
    }
  | {
      action: "type";
      selector?: string;
      target?: BrowserSemanticTarget;
      frame?: string | number;
      text: string;
      clearFirst?: boolean;
      pressEnter?: boolean;
      inputMode?: "auto" | "insertText" | "dom";
    }
  | {
      action: "keypress";
      key: string;
      modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift">;
    }
  | {
      action: "hover";
      selector?: string;
      target?: BrowserSemanticTarget;
    }
  | {
      action: "scroll";
      selector?: string;
      target?: BrowserSemanticTarget;
      direction?: "up" | "down" | "left" | "right";
      amount?: number;
      deltaX?: number;
      deltaY?: number;
    }
  | {
      action: "select";
      selector?: string;
      target?: BrowserSemanticTarget;
      value?: string;
      label?: string;
    }
  | {
      action: "wait";
      selector?: string;
      target?: BrowserSemanticTarget;
      text?: string;
      textGone?: string;
      urlContains?: string;
      hidden?: boolean;
      visible?: boolean;
      networkIdleMs?: number;
      timeoutMs?: number;
      sleepMs?: number;
    }
  | {
      action: "upload";
      selector?: string;
      target?: BrowserSemanticTarget;
      triggerSelector?: string;
      triggerTarget?: BrowserSemanticTarget;
      files: string[];
      timeoutMs?: number;
    };

export interface BrowserRunStepsParams {
  steps: BrowserStep[];
  stopOnError?: boolean;
  observe?: "none" | "compact" | "interactive" | "diff";
  observeMaxChars?: number;
}

export interface BrowserStepOutcome {
  index: number;
  action: BrowserStep["action"];
  ok: boolean;
  elapsedMs: number;
  result?: unknown;
  error?: string;
}

export interface BrowserRunStepsResult {
  ok: boolean;
  totalSteps: number;
  completedSteps: number;
  elapsedMs: number;
  steps: BrowserStepOutcome[];
  snapshot?: BrowserSnapshotResult;
}

export interface BrowserProfileInfo {
  name: string;
  active: boolean;
  locked: boolean;
  headless?: boolean;
  lastUsedAt?: string;
}

export interface BrowserProfileParams {
  action: "open" | "list" | "status" | "delete";
  profile?: string;
  headless?: boolean;
  browser?: "chrome" | "edge" | "chromium" | "any";
  url?: string;
}

export interface BrowserTakeoverParams {
  action: "start" | "wait" | "finish";
  reason?: string;
  url?: string;
  urlContains?: string;
  urlNotContains?: string;
  selector?: string;
  target?: BrowserSemanticTarget;
  text?: string;
  textGone?: string;
  timeoutMs?: number;
  returnToHeadless?: boolean;
}

export interface BrowserTakeoverResult {
  ok: boolean;
  status: "takeover_active" | "waiting" | "completed" | "finished";
  profile: string | null;
  headless: boolean;
  url: string;
  elapsedMs?: number;
  condition?: string;
  message?: string;
}

export interface BrowserRecordParams {
  action: "start" | "stop" | "status" | "export" | "clear";
  format?: "steps_json" | "skill_md";
  skillName?: string;
  redactAllInputs?: boolean;
}
