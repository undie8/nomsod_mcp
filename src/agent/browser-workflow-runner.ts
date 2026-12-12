import type {
  BrowserClickParams,
  BrowserNavigateParams,
  BrowserRunStepsParams,
  BrowserRunStepsResult,
  BrowserScrollParams,
  BrowserSelectParams,
  BrowserSemanticTarget,
  BrowserSnapshotParams,
  BrowserSnapshotResult,
  BrowserStepOutcome,
  BrowserTypeParams,
  BrowserUploadFilesParams,
  BrowserWaitParams
} from "../shared/browser-types.js";

export interface BrowserWorkflowDriver {
  ensureBrowser(): Promise<void>;
  navigate(params: BrowserNavigateParams): Promise<unknown>;
  click(params: BrowserClickParams): Promise<unknown>;
  type(params: BrowserTypeParams): Promise<unknown>;
  keypress(params: { key: string; modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift"> }): Promise<unknown>;
  hover(params: { selector?: string; target?: BrowserSemanticTarget }): Promise<unknown>;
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
  if (!Array.isArray(params.steps) || params.steps.length === 0 || params.steps.length > 32) {
    throw new Error("steps must contain between 1 and 32 browser steps");
  }
  await driver.ensureBrowser();
  const started = Date.now();
  const stopOnError = params.stopOnError !== false;
  const outcomes: BrowserStepOutcome[] = [];
  let allOk = true;

  for (let i = 0; i < params.steps.length; i++) {
    const step = params.steps[i];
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
          result = await driver.hover({ selector: step.selector, target: step.target });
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
        index: i,
        action: step.action,
        ok: true,
        elapsedMs: Date.now() - stepStart,
        result
      });
    } catch (err: unknown) {
      allOk = false;
      const msg = err instanceof Error ? err.message : String(err || "Step failed");
      outcomes.push({
        index: i,
        action: step.action,
        ok: false,
        elapsedMs: Date.now() - stepStart,
        error: msg
      });
      if (stopOnError) break;
    }
  }

  let snapshot: BrowserSnapshotResult | undefined;
  const observe = params.observe ?? "none";
  if (observe !== "none") {
    try {
      snapshot = await driver.snapshot({
        mode: observe === "interactive" ? "interactive" : "compact",
        diff: observe === "diff",
        maxChars: params.observeMaxChars
      });
    } catch {
      // Best-effort observation after steps; do not hide step outcomes
    }
  }

  return {
    ok: allOk,
    totalSteps: params.steps.length,
    completedSteps: outcomes.filter(o => o.ok).length,
    elapsedMs: Date.now() - started,
    steps: outcomes,
    ...(snapshot ? { snapshot } : {})
  };
}
