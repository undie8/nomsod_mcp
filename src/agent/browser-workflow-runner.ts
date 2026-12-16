import crypto from "node:crypto";
import type {
  BrowserClickParams,
  BrowserDragParams,
  BrowserJudgeReport,
  BrowserKeyModifier,
  BrowserNavigateParams,
  BrowserRunStepsParams,
  BrowserRunStepsResult,
  BrowserScrollParams,
  BrowserSelectParams,
  BrowserSemanticTarget,
  BrowserSnapshotParams,
  BrowserSnapshotResult,
  BrowserStep,
  BrowserStepOutcome,
  BrowserTypeParams,
  BrowserUploadFilesParams,
  BrowserWaitParams
} from "../shared/browser-types.js";
import { evaluateBrowserOutcome } from "./browser-gotchas.js";

const DEFAULT_CHUNK_TIMEOUT_MS = 50_000;
const CONTINUATION_TTL_MS = 15 * 60 * 1000;
const MAX_CONTINUATIONS = 50;

interface ContinuationEntry {
  remainingSteps: BrowserStep[];
  startIndex: number;
  totalSteps: number;
  priorCompleted: number;
  priorAllOk: boolean;
  stopOnError: boolean;
  observe: "none" | "compact" | "interactive" | "diff";
  observeMaxChars?: number;
  autoJudge?: boolean;
  createdAt: number;
}

const continuationStore = new Map<string, ContinuationEntry>();

function pruneContinuations(now = Date.now()): void {
  for (const [token, entry] of continuationStore.entries()) {
    if (now - entry.createdAt > CONTINUATION_TTL_MS) {
      continuationStore.delete(token);
    }
  }
  while (continuationStore.size > MAX_CONTINUATIONS) {
    const oldest = continuationStore.keys().next().value;
    if (oldest === undefined) break;
    continuationStore.delete(oldest);
  }
}

export function clearWorkflowContinuations(): void {
  continuationStore.clear();
}

export interface BrowserWorkflowDriver {
  ensureBrowser(): Promise<void>;
  navigate(params: BrowserNavigateParams): Promise<unknown>;
  click(params: BrowserClickParams): Promise<unknown>;
  type(params: BrowserTypeParams): Promise<unknown>;
  keypress(params: { key: string; modifiers?: BrowserKeyModifier[] }): Promise<unknown>;
  hover(params: {
    selector?: string;
    target?: BrowserSemanticTarget;
    frame?: string | number;
    force?: boolean;
    actionTimeoutMs?: number;
  }): Promise<unknown>;
  drag?(params: BrowserDragParams): Promise<unknown>;
  scroll(params: BrowserScrollParams): Promise<unknown>;
  selectOption(params: BrowserSelectParams): Promise<unknown>;
  waitFor(params: BrowserWaitParams): Promise<unknown>;
  uploadFiles(params: BrowserUploadFilesParams): Promise<unknown>;
  snapshot(params: BrowserSnapshotParams): Promise<BrowserSnapshotResult>;
}

export async function executeBrowserSteps(
  params: BrowserRunStepsParams,
  driver: BrowserWorkflowDriver
): Promise<BrowserRunStepsResult> {
  pruneContinuations();

  let stepsToRun: BrowserStep[];
  let startIndex = 0;
  let totalSteps: number;
  let priorCompleted = 0;
  let allOk = true;
  let stopOnError = params.stopOnError !== false;
  let observe = params.observe ?? "none";
  let observeMaxChars = params.observeMaxChars;
  let autoJudge = params.autoJudge;

  if (typeof params.continuationToken === "string" && params.continuationToken.trim()) {
    const token = params.continuationToken.trim();
    const saved = continuationStore.get(token);
    if (!saved) {
      throw new Error(`Invalid or expired continuationToken: ${token}`);
    }
    continuationStore.delete(token);
    stepsToRun = saved.remainingSteps;
    startIndex = saved.startIndex;
    totalSteps = saved.totalSteps;
    priorCompleted = saved.priorCompleted;
    allOk = saved.priorAllOk;
    stopOnError = params.stopOnError !== undefined ? params.stopOnError !== false : saved.stopOnError;
    observe = params.observe ?? saved.observe;
    observeMaxChars = params.observeMaxChars ?? saved.observeMaxChars;
    autoJudge = params.autoJudge ?? saved.autoJudge;
  } else {
    if (!Array.isArray(params.steps) || params.steps.length === 0 || params.steps.length > 32) {
      throw new Error("steps must contain between 1 and 32 browser steps");
    }
    stepsToRun = params.steps;
    totalSteps = params.steps.length;
  }

  const chunkTimeoutMs =
    typeof params.chunkTimeoutMs === "number" && Number.isFinite(params.chunkTimeoutMs)
      ? Math.min(Math.max(Math.trunc(params.chunkTimeoutMs), 50), 120_000)
      : DEFAULT_CHUNK_TIMEOUT_MS;

  await driver.ensureBrowser();
  const started = Date.now();
  const outcomes: BrowserStepOutcome[] = [];
  let pausedAtOffset = -1;

  for (let offset = 0; offset < stepsToRun.length; offset++) {
    if (offset > 0 && Date.now() - started >= chunkTimeoutMs) {
      pausedAtOffset = offset;
      break;
    }
    const step = stepsToRun[offset];
    const stepIndex = startIndex + offset;
    const stepStart = Date.now();
    try {
      let result: unknown;
      switch (step.action) {
        case "navigate":
          result = await driver.navigate({ url: step.url, timeoutMs: step.timeoutMs });
          break;
        case "click":
          result = await driver.click(step);
          break;
        case "clickAt":
          result = await driver.click({
            x: step.x,
            y: step.y,
            button: step.button,
            clickCount: step.clickCount
          });
          break;
        case "type":
          result = await driver.type(step);
          break;
        case "keypress":
          result = await driver.keypress({ key: step.key, modifiers: step.modifiers });
          break;
        case "hover":
          result = await driver.hover({
            selector: step.selector,
            target: step.target,
            frame: step.frame,
            force: step.force,
            actionTimeoutMs: step.actionTimeoutMs
          });
          break;
        case "drag":
          if (!driver.drag) {
            throw new Error("Drag action is not supported by this browser driver");
          }
          result = await driver.drag(step);
          break;
        case "scroll":
          result = await driver.scroll(step);
          break;
        case "select":
          result = await driver.selectOption(step);
          break;
        case "wait":
          if (typeof step.sleepMs === "number" && step.sleepMs > 0) {
            const clamped = Math.min(Math.max(Math.trunc(step.sleepMs), 10), 15_000);
            await new Promise(resolve => setTimeout(resolve, clamped));
            result = { ok: true, condition: `sleep(${clamped}ms)`, elapsedMs: clamped };
          } else {
            result = await driver.waitFor(step);
          }
          break;
        case "upload":
          result = await driver.uploadFiles(step);
          break;
        default:
          throw new Error(`Unsupported browser step action: ${String((step as { action?: unknown })?.action)}`);
      }
      outcomes.push({
        index: stepIndex,
        action: step.action,
        ok: true,
        elapsedMs: Date.now() - stepStart,
        result
      });
    } catch (err: unknown) {
      allOk = false;
      const msg = err instanceof Error ? err.message : String(err || "Step failed");
      outcomes.push({
        index: stepIndex,
        action: step.action,
        ok: false,
        elapsedMs: Date.now() - stepStart,
        error: msg
      });
      if (stopOnError) break;
    }
  }

  const chunkCompleted = outcomes.filter(o => o.ok).length;
  const completedSteps = priorCompleted + chunkCompleted;

  if (pausedAtOffset !== -1) {
    const remainingSteps = stepsToRun.slice(pausedAtOffset);
    const continuationToken = `cont_${crypto.randomBytes(8).toString("hex")}`;
    continuationStore.set(continuationToken, {
      remainingSteps,
      startIndex: startIndex + pausedAtOffset,
      totalSteps,
      priorCompleted: completedSteps,
      priorAllOk: allOk,
      stopOnError,
      observe,
      observeMaxChars,
      autoJudge,
      createdAt: Date.now()
    });
    pruneContinuations();
    return {
      ok: allOk,
      status: "partial",
      totalSteps,
      completedSteps,
      remainingCount: remainingSteps.length,
      continuationToken,
      elapsedMs: Date.now() - started,
      steps: outcomes
    };
  }

  let snapshot: BrowserSnapshotResult | undefined;
  if (observe !== "none") {
    try {
      snapshot = await driver.snapshot({
        mode: observe === "interactive" ? "interactive" : "compact",
        diff: observe === "diff",
        maxChars: observeMaxChars
      });
    } catch {
      // Best-effort observation after steps; do not hide step outcomes
    }
  }

  const shouldJudge =
    autoJudge === true || (autoJudge !== false && observe !== "none");
  let judgeReport: BrowserJudgeReport | undefined;
  if (shouldJudge) {
    let judgeSnapshot = snapshot;
    if (!judgeSnapshot) {
      try {
        judgeSnapshot = await driver.snapshot({
          mode: "compact",
          maxChars: 2_000,
          contentBoundaries: false
        });
      } catch {
        // Best-effort snapshot for auto-judge
      }
    }
    let lastNav: Extract<BrowserStep, { action: "navigate" }> | undefined;
    for (let i = stepsToRun.length - 1; i >= 0; i--) {
      const s = stepsToRun[i];
      if (s && s.action === "navigate") {
        lastNav = s;
        break;
      }
    }
    judgeReport = evaluateBrowserOutcome({
      url: judgeSnapshot?.url,
      title: judgeSnapshot?.title,
      textSnippet: judgeSnapshot?.htmlSnippet || judgeSnapshot?.textContent,
      contentBoundaryId: judgeSnapshot?.contentBoundaryId,
      stepResults: outcomes,
      requestedUrl: lastNav?.url
    });
  }

  return {
    ok: allOk,
    status: allOk ? "completed" : "failed",
    totalSteps,
    completedSteps,
    remainingCount: 0,
    elapsedMs: Date.now() - started,
    steps: outcomes,
    ...(snapshot ? { snapshot } : {}),
    ...(judgeReport ? { judgeReport } : {})
  };
}
