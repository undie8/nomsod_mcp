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
  ownerId?: string;
}

export interface BrowserNewTabResult {
  ok: boolean;
  targetId: string;
  url: string;
  title: string;
  selected: boolean;
  ownerId?: string;
}

export interface BrowserCloseTabParams {
  targetId?: string;
  ownerId?: string;
  force?: boolean;
}

export interface BrowserCloseTabResult {
  ok: boolean;
  targetId: string;
  closed: boolean;
  activeTargetId: string | null;
}

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  selected: boolean;
  ownerId?: string;
  isPopup?: boolean;
  openerId?: string;
}

export type BrowserTabOwnershipErrorCode = "tab-taken" | "tab-closed";

export type BrowserKeyModifier = "Alt" | "Control" | "Meta" | "Shift" | "Mod" | "Primary";

export interface BrowserClickParams {
  selector?: string;
  target?: BrowserSemanticTarget;
  frame?: string | number;
  x?: number;
  y?: number;
  button?: "left" | "right" | "middle";
  clickCount?: number;
  synthetic?: boolean;
  force?: boolean;
  actionTimeoutMs?: number;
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
  force?: boolean;
  actionTimeoutMs?: number;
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
  contentBoundaries?: boolean;
  modalScope?: boolean;
  useAxTree?: boolean;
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
  contentBoundaryId?: string;
  snapshotSource?: "axtree" | "dom";
  modalScoped?: boolean;
  webMcpTools?: BrowserWebMcpTool[];
}

export interface BrowserWaitParams {
  selector?: string;
  target?: BrowserSemanticTarget;
  frame?: string | number;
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
  frame?: string | number;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  deltaX?: number;
  deltaY?: number;
  useMouseWheel?: boolean;
}

export interface BrowserScrollResult {
  ok: boolean;
  deltaX: number;
  deltaY: number;
  healedRef?: boolean;
  mouseWheel?: boolean;
}

export interface BrowserDragParams {
  fromSelector?: string;
  fromTarget?: BrowserSemanticTarget;
  toSelector?: string;
  toTarget?: BrowserSemanticTarget;
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
  steps?: number;
}

export interface BrowserDragResult {
  ok: boolean;
  from: { x: number; y: number };
  to: { x: number; y: number };
  steps: number;
}

export interface BrowserSelectParams {
  selector?: string;
  target?: BrowserSemanticTarget;
  frame?: string | number;
  value?: string;
  label?: string;
  force?: boolean;
  actionTimeoutMs?: number;
}

export interface BrowserSelectResult {
  ok: boolean;
  selector: string;
  value: string;
  label: string;
}

export interface BrowserScreenshotClip {
  x: number;
  y: number;
  width: number;
  height: number;
  scale?: number;
}

export type BrowserScreenshotFormat = "png" | "jpeg" | "webp";

export interface BrowserScreenshotParams {
  fullPage?: boolean;
  format?: BrowserScreenshotFormat;
  quality?: number;
  clip?: BrowserScreenshotClip;
}

export interface BrowserScreenshotResult {
  base64: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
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
  frame?: string | number;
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
      force?: boolean;
      actionTimeoutMs?: number;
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
      force?: boolean;
      actionTimeoutMs?: number;
    }
  | {
      action: "keypress";
      key: string;
      modifiers?: BrowserKeyModifier[];
    }
  | {
      action: "hover";
      selector?: string;
      target?: BrowserSemanticTarget;
      frame?: string | number;
      force?: boolean;
      actionTimeoutMs?: number;
    }
  | {
      action: "drag";
      fromSelector?: string;
      fromTarget?: BrowserSemanticTarget;
      toSelector?: string;
      toTarget?: BrowserSemanticTarget;
      fromX?: number;
      fromY?: number;
      toX?: number;
      toY?: number;
      steps?: number;
    }
  | {
      action: "scroll";
      selector?: string;
      target?: BrowserSemanticTarget;
      frame?: string | number;
      direction?: "up" | "down" | "left" | "right";
      amount?: number;
      deltaX?: number;
      deltaY?: number;
      useMouseWheel?: boolean;
    }
  | {
      action: "select";
      selector?: string;
      target?: BrowserSemanticTarget;
      frame?: string | number;
      value?: string;
      label?: string;
      force?: boolean;
      actionTimeoutMs?: number;
    }
  | {
      action: "wait";
      selector?: string;
      target?: BrowserSemanticTarget;
      frame?: string | number;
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
      frame?: string | number;
      triggerSelector?: string;
      triggerTarget?: BrowserSemanticTarget;
      files: string[];
      timeoutMs?: number;
    };

export interface BrowserRunStepsParams {
  steps?: BrowserStep[];
  stopOnError?: boolean;
  observe?: "none" | "compact" | "interactive" | "diff";
  observeMaxChars?: number;
  chunkTimeoutMs?: number;
  continuationToken?: string;
  autoJudge?: boolean;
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
  status?: "completed" | "partial" | "failed";
  totalSteps: number;
  completedSteps: number;
  remainingCount?: number;
  continuationToken?: string;
  elapsedMs: number;
  steps: BrowserStepOutcome[];
  snapshot?: BrowserSnapshotResult;
  judgeReport?: BrowserJudgeReport;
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
  includeHttpSteps?: boolean;
}

export type BrowserNetworkAbortReason =
  | "Failed"
  | "Aborted"
  | "TimedOut"
  | "AccessDenied"
  | "ConnectionClosed"
  | "ConnectionReset"
  | "ConnectionRefused"
  | "ConnectionAborted"
  | "ConnectionFailed"
  | "NameNotResolved"
  | "InternetDisconnected"
  | "AddressUnreachable"
  | "BlockedByClient"
  | "BlockedByResponse";

export interface BrowserNetworkMockRule {
  id: string;
  urlPattern: string;
  method?: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  contentType?: string;
  abortReason?: BrowserNetworkAbortReason;
}

export interface BrowserNetworkMockParams {
  action: "add" | "remove" | "clear" | "list";
  id?: string;
  urlPattern?: string;
  method?: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  contentType?: string;
  abortReason?: BrowserNetworkAbortReason;
}

export interface BrowserNetworkMockResult {
  ok: boolean;
  action: BrowserNetworkMockParams["action"];
  rules: BrowserNetworkMockRule[];
  removed?: boolean;
  matchedCount?: number;
}

export type BrowserNetworkPreset = "none" | "offline" | "slow-3g" | "fast-3g" | "4g";

export interface BrowserEmulateParams {
  cpuThrottlingRate?: number;
  networkPreset?: BrowserNetworkPreset;
  offline?: boolean;
  latencyMs?: number;
  downloadThroughput?: number;
  uploadThroughput?: number;
  geolocation?: { latitude: number; longitude: number; accuracy?: number } | null;
  timezoneId?: string;
}

export interface BrowserEmulateResult {
  ok: boolean;
  applied: Record<string, unknown>;
}

export interface BrowserScreencastParams {
  action: "start" | "latest" | "stop" | "status";
  format?: "jpeg" | "png";
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  everyNthFrame?: number;
  bufferSize?: number;
}

export interface BrowserScreencastFrame {
  data: string;
  mimeType: "image/jpeg" | "image/png";
  bytes: number;
  sessionId: number;
  timestamp: number;
  deviceWidth?: number;
  deviceHeight?: number;
  sequence: number;
}

export interface BrowserWebVitals {
  lcpMs: number | null;
  cls: number | null;
  inpMs: number | null;
  ttfbMs: number | null;
}

export interface BrowserHighlightParams {
  selector?: string;
  backendNodeId?: number;
  durationMs?: number;
  color?: { r: number; g: number; b: number; a?: number };
}

export type BrowserWebMcpOriginScope = "origin" | "cross-origin";

export interface BrowserWebMcpAnnotations {
  readOnlyHint?: boolean;
  consequentialHint?: boolean;
  untrustedContentHint?: boolean;
}

export interface BrowserWebMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  origin?: string;
  originScope: BrowserWebMcpOriginScope;
  source: "cdp" | "declarative_form";
  annotations?: BrowserWebMcpAnnotations;
  formSelector?: string;
}

export interface BrowserWebMcpParams {
  action: "list" | "invoke";
  name?: string;
  arguments?: Record<string, unknown>;
  allowConsequential?: boolean;
  allowCrossOrigin?: boolean;
  timeoutMs?: number;
}

export interface BrowserWebMcpListResult {
  ok: boolean;
  action: "list";
  cdpSupported: boolean;
  pageOrigin: string;
  count: number;
  tools: BrowserWebMcpTool[];
}

export interface BrowserWebMcpInvokeResult {
  ok: boolean;
  action: "invoke";
  name: string;
  source: "cdp" | "declarative_form";
  originScope: BrowserWebMcpOriginScope;
  untrustedWrapped?: boolean;
  contentBoundaryId?: string;
  result: unknown;
}

export interface BrowserRecordedHttpStep {
  method: string;
  urlTemplate: string;
  headers?: Record<string, string>;
  bodyTemplate?: unknown;
  expectedStatusClass?: number;
  expectedTopLevelKeys?: string[];
}

export type BrowserReplayTier = "direct_http" | "in_page_fetch" | "browser_steps";

export interface BrowserReplayFlowParams {
  httpSteps?: BrowserRecordedHttpStep[];
  browserSteps?: BrowserStep[];
  params?: Record<string, string | number | boolean>;
  allowWrite?: boolean;
  allowPrivateNetwork?: boolean;
  allowInPageFallback?: boolean;
  timeoutMs?: number;
  observe?: "none" | "compact" | "interactive" | "diff";
}

export interface BrowserReplayHttpStepResult {
  index: number;
  method: string;
  url: string;
  status: number;
  ok: boolean;
  tierUsed: "direct_http" | "in_page_fetch";
  driftDetected: boolean;
  driftReason?: string;
  responseSummary?: string;
  topLevelKeys?: string[];
}

export interface BrowserReplayFlowResult {
  ok: boolean;
  tierUsed: BrowserReplayTier;
  driftDetected: boolean;
  fallbackReason?: string;
  steps: BrowserReplayHttpStepResult[];
  browserResult?: BrowserRunStepsResult;
  elapsedMs: number;
}

export type BrowserGotchaCategory =
  | "bot_block"
  | "captcha"
  | "prompt_injection"
  | "auth_wall"
  | "cookie_banner"
  | "selector_quirk"
  | "other";

export interface BrowserSiteGotcha {
  host: string;
  category: BrowserGotchaCategory;
  selector?: string;
  summary: string;
  recordedAt: string;
}

export interface BrowserJudgeReport {
  ok: boolean;
  botBlockOrCaptchaDetected: boolean;
  promptInjectionDetected: boolean;
  authWallDetected: boolean;
  signals: string[];
  extractedGotchas: BrowserSiteGotcha[];
}

