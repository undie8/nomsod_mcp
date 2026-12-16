import {
  cropScreenAction,
  triggerCaptureBurstBestEffort,
  waitForScreenChangeAction
} from "./capture-helper.js";
import { cuaManager } from "./cua-helper.js";
import {
  desktopClick,
  desktopFocusWindow,
  desktopGetCursorPosition,
  desktopKeyPress,
  desktopListWindows,
  desktopMouseMove,
  desktopType
} from "./desktop-helper.js";
import { requiredString } from "./system-info-helper.js";
import {
  annotateImageWithBoxes,
  captureScreenshot,
  extractAnnotatableBoxes,
  getImageDimensionsFromBase64,
  mapImageToDesktopCoords
} from "./visual-helper.js";

export interface DesktopActionDeps {
  cua: Pick<
    typeof cuaManager,
    | "click"
    | "moveCursor"
    | "typeText"
    | "keyPress"
    | "listWindows"
    | "status"
    | "windowState"
    | "verifyState"
    | "setValue"
    | "invokeMenu"
    | "runSteps"
    | "runScript"
    | "rawCall"
  >;
  captureScreenshot: typeof captureScreenshot;
  desktopClick: typeof desktopClick;
  desktopMouseMove: typeof desktopMouseMove;
  desktopGetCursorPosition: typeof desktopGetCursorPosition;
  desktopType: typeof desktopType;
  desktopKeyPress: typeof desktopKeyPress;
  desktopListWindows: typeof desktopListWindows;
  desktopFocusWindow: typeof desktopFocusWindow;
  mapImageToDesktopCoords: typeof mapImageToDesktopCoords;
  getImageDimensionsFromBase64: typeof getImageDimensionsFromBase64;
  extractAnnotatableBoxes: typeof extractAnnotatableBoxes;
  annotateImageWithBoxes: typeof annotateImageWithBoxes;
  triggerCaptureBurst?: (durationMs?: number) => void;
  waitForScreenChange?: typeof waitForScreenChangeAction;
  cropScreen?: typeof cropScreenAction;
}

const defaultDesktopActionDeps: DesktopActionDeps = {
  cua: cuaManager,
  captureScreenshot,
  desktopClick,
  desktopMouseMove,
  desktopGetCursorPosition,
  desktopType,
  desktopKeyPress,
  desktopListWindows,
  desktopFocusWindow,
  mapImageToDesktopCoords,
  getImageDimensionsFromBase64,
  extractAnnotatableBoxes,
  annotateImageWithBoxes,
  triggerCaptureBurst: triggerCaptureBurstBestEffort,
  waitForScreenChange: waitForScreenChangeAction,
  cropScreen: cropScreenAction
};

export async function executeDesktopAction(
  method: string,
  params: Record<string, unknown>,
  deps: DesktopActionDeps = defaultDesktopActionDeps
): Promise<unknown> {
  switch (method) {
    case "desktop.screenshot": {
      const screenMode = params.screenMode === "virtual" ? "virtual" : "primary";
      const maxEdge = typeof params.maxEdge === "number" ? params.maxEdge : undefined;
      const format = params.format === "jpeg" ? "jpeg" : params.format === "png" ? "png" : undefined;
      const quality = typeof params.quality === "number" ? params.quality : undefined;
      return deps.captureScreenshot({ screenMode, maxEdge, format, quality });
    }

    case "desktop.wait_for_screen_change": {
      const sinceSeq = typeof params.sinceSeq === "number" ? Math.trunc(params.sinceSeq) : 0;
      const timeoutMs = typeof params.timeoutMs === "number" ? Math.trunc(params.timeoutMs) : undefined;
      const minChangeRatio =
        typeof params.minChangeRatio === "number" && Number.isFinite(params.minChangeRatio)
          ? params.minChangeRatio
          : undefined;
      const includeImage = typeof params.includeImage === "boolean" ? params.includeImage : true;
      const displayIndex =
        typeof params.displayIndex === "number" && Number.isFinite(params.displayIndex)
          ? Math.max(0, Math.trunc(params.displayIndex))
          : undefined;
      const maxHeight =
        typeof params.maxHeight === "number" && Number.isFinite(params.maxHeight)
          ? Math.max(0, Math.trunc(params.maxHeight))
          : undefined;
      const jpegQuality =
        typeof params.jpegQuality === "number" && Number.isFinite(params.jpegQuality)
          ? Math.trunc(params.jpegQuality)
          : undefined;
      const waitFn = deps.waitForScreenChange ?? waitForScreenChangeAction;
      return waitFn({
        sinceSeq,
        timeoutMs,
        minChangeRatio,
        includeImage,
        displayIndex,
        maxHeight,
        jpegQuality
      });
    }

    case "desktop.crop_screen": {
      const x = typeof params.x === "number" && Number.isFinite(params.x) ? Math.trunc(params.x) : NaN;
      const y = typeof params.y === "number" && Number.isFinite(params.y) ? Math.trunc(params.y) : NaN;
      const w = typeof params.w === "number" && Number.isFinite(params.w) ? Math.trunc(params.w) : NaN;
      const h = typeof params.h === "number" && Number.isFinite(params.h) ? Math.trunc(params.h) : NaN;
      if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(w) || !Number.isInteger(h)) {
        throw new Error("x, y, w, and h must be integers in normalized 0..1000 screen coordinates");
      }
      if (w < 1 || h < 1) {
        throw new Error("w and h must be >= 1");
      }
      const jpegQuality =
        typeof params.jpegQuality === "number" && Number.isFinite(params.jpegQuality)
          ? Math.trunc(params.jpegQuality)
          : undefined;
      const displayIndex =
        typeof params.displayIndex === "number" && Number.isFinite(params.displayIndex)
          ? Math.max(0, Math.trunc(params.displayIndex))
          : undefined;
      const cropFn = deps.cropScreen ?? cropScreenAction;
      return cropFn({ x, y, w, h, jpegQuality, displayIndex });
    }

    case "desktop.click": {
      const elementToken =
        typeof params.elementToken === "string" && params.elementToken
          ? params.elementToken
          : undefined;
      const pid = typeof params.pid === "number" ? Math.trunc(params.pid) : undefined;
      const windowId = typeof params.windowId === "number" ? Math.trunc(params.windowId) : undefined;
      const targetKind =
        params.targetKind === "window" || params.targetKind === "desktop"
          ? params.targetKind
          : undefined;
      const deliveryMode =
        params.deliveryMode === "background" || params.deliveryMode === "foreground"
          ? params.deliveryMode
          : undefined;
      const explicitAction =
        params.action === "click" ||
        params.action === "double_click" ||
        params.action === "right_click"
          ? params.action
          : undefined;
      const useBackgroundEngine =
        params.engine !== "legacy" &&
        (Boolean(elementToken) ||
          pid !== undefined ||
          windowId !== undefined ||
          targetKind !== undefined ||
          deliveryMode !== undefined ||
          explicitAction !== undefined ||
          params.engine === "background");

      const rawX = typeof params.x === "number" ? params.x : undefined;
      const rawY = typeof params.y === "number" ? params.y : undefined;
      let mappedX = rawX;
      let mappedY = rawY;
      let mappedCoordinates:
        | { imageX: number; imageY: number; desktopX: number; desktopY: number }
        | undefined;
      if (params.coordinateSpace === "image") {
        if (elementToken || pid !== undefined || windowId !== undefined) {
          throw new Error(
            "coordinateSpace='image' is only supported for full-desktop coordinates (omit pid, windowId, and elementToken)."
          );
        }
        if (rawX !== undefined && rawY !== undefined) {
          const mapped = deps.mapImageToDesktopCoords(rawX, rawY);
          mappedX = mapped.desktopX;
          mappedY = mapped.desktopY;
          mappedCoordinates = {
            imageX: rawX,
            imageY: rawY,
            desktopX: mapped.desktopX,
            desktopY: mapped.desktopY
          };
        }
      }

      if (useBackgroundEngine) {
        const button =
          params.button === "left" || params.button === "right" || params.button === "middle"
            ? params.button
            : undefined;
        const action =
          explicitAction ?? (params.double === true ? "double_click" : "click");
        const res = await deps.cua.click({
          pid,
          windowId,
          targetKind,
          elementToken,
          x: mappedX,
          y: mappedY,
          action,
          button,
          deliveryMode,
          session: typeof params.session === "string" && params.session ? params.session : undefined
        });
        deps.triggerCaptureBurst?.(1_500);
        return res;
      }

      const button = params.button === "right" || params.button === "middle" ? params.button : "left";
      const double = Boolean(params.double);
      const clickResult = await deps.desktopClick({ x: mappedX, y: mappedY, button, double });
      deps.triggerCaptureBurst?.(1_500);
      return mappedCoordinates ? { ...clickResult, mappedCoordinates } : clickResult;
    }

    case "desktop.mouse_move": {
      const rawX = typeof params.x === "number" ? params.x : 0;
      const rawY = typeof params.y === "number" ? params.y : 0;
      const pid = typeof params.pid === "number" ? Math.trunc(params.pid) : undefined;
      const windowId = typeof params.windowId === "number" ? Math.trunc(params.windowId) : undefined;
      let x = rawX;
      let y = rawY;
      let mappedCoordinates:
        | { imageX: number; imageY: number; desktopX: number; desktopY: number }
        | undefined;
      if (params.coordinateSpace === "image") {
        if (pid !== undefined || windowId !== undefined) {
          throw new Error(
            "coordinateSpace='image' is only supported for full-desktop coordinates (omit pid and windowId)."
          );
        }
        const mapped = deps.mapImageToDesktopCoords(rawX, rawY);
        x = mapped.desktopX;
        y = mapped.desktopY;
        mappedCoordinates = {
          imageX: rawX,
          imageY: rawY,
          desktopX: mapped.desktopX,
          desktopY: mapped.desktopY
        };
      }
      const deliveryMode =
        params.deliveryMode === "background" || params.deliveryMode === "foreground"
          ? params.deliveryMode
          : undefined;
      const useBackgroundEngine =
        params.engine !== "legacy" &&
        (pid !== undefined || windowId !== undefined || deliveryMode !== undefined || params.engine === "background");
      if (useBackgroundEngine) {
        return deps.cua.moveCursor({
          x,
          y,
          pid,
          windowId,
          deliveryMode,
          session: typeof params.session === "string" && params.session ? params.session : undefined
        });
      }
      const moveResult = await deps.desktopMouseMove({ x, y });
      return mappedCoordinates ? { ...moveResult, mappedCoordinates } : moveResult;
    }

    case "desktop.get_cursor":
    case "desktop.get_cursor_position": {
      return deps.desktopGetCursorPosition();
    }

    case "desktop.type": {
      const text = typeof params.text === "string" ? params.text : "";
      const delayMs = typeof params.delayMs === "number" ? params.delayMs : undefined;
      const elementToken =
        typeof params.elementToken === "string" && params.elementToken
          ? params.elementToken
          : undefined;
      const pid = typeof params.pid === "number" ? Math.trunc(params.pid) : undefined;
      const windowId = typeof params.windowId === "number" ? Math.trunc(params.windowId) : undefined;
      const deliveryMode =
        params.deliveryMode === "background" || params.deliveryMode === "foreground"
          ? params.deliveryMode
          : undefined;
      const useBackgroundEngine =
        params.engine !== "legacy" &&
        (Boolean(elementToken) || pid !== undefined || windowId !== undefined || deliveryMode !== undefined || params.engine === "background");
      if (useBackgroundEngine) {
        const res = await deps.cua.typeText({
          text,
          pid,
          windowId,
          elementToken,
          deliveryMode,
          session: typeof params.session === "string" && params.session ? params.session : undefined
        });
        deps.triggerCaptureBurst?.(1_500);
        return res;
      }
      const typeResult = await deps.desktopType({ text, delayMs });
      deps.triggerCaptureBurst?.(1_500);
      return typeResult;
    }

    case "desktop.key_press": {
      const key = requiredString(params, "key");
      const modifiers = Array.isArray(params.modifiers)
        ? params.modifiers.filter(
            (m): m is "ctrl" | "alt" | "shift" | "meta" | "cmd" =>
              m === "ctrl" || m === "alt" || m === "shift" || m === "meta" || m === "cmd"
          )
        : undefined;
      const elementToken =
        typeof params.elementToken === "string" && params.elementToken
          ? params.elementToken
          : undefined;
      const pid = typeof params.pid === "number" ? Math.trunc(params.pid) : undefined;
      const windowId = typeof params.windowId === "number" ? Math.trunc(params.windowId) : undefined;
      const deliveryMode =
        params.deliveryMode === "background" || params.deliveryMode === "foreground"
          ? params.deliveryMode
          : undefined;
      const useBackgroundEngine =
        params.engine !== "legacy" &&
        (Boolean(elementToken) || pid !== undefined || windowId !== undefined || deliveryMode !== undefined || params.engine === "background");
      if (useBackgroundEngine) {
        const res = await deps.cua.keyPress({
          key,
          modifiers,
          pid,
          windowId,
          elementToken,
          deliveryMode,
          session: typeof params.session === "string" && params.session ? params.session : undefined
        });
        deps.triggerCaptureBurst?.(1_500);
        return res;
      }
      const keyResult = await deps.desktopKeyPress({ key, modifiers });
      deps.triggerCaptureBurst?.(1_500);
      return keyResult;
    }

    case "desktop.list_windows": {
      const filter = typeof params.filter === "string" && params.filter ? params.filter : undefined;
      const app = typeof params.app === "string" && params.app ? params.app : undefined;
      const pid = typeof params.pid === "number" ? Math.trunc(params.pid) : undefined;
      const onScreenOnly = typeof params.onScreenOnly === "boolean" ? params.onScreenOnly : undefined;
      const includeApps = params.includeApps === true;
      const session = typeof params.session === "string" && params.session ? params.session : undefined;

      if (params.engine === "legacy") {
        const legacy = await deps.desktopListWindows({ filter: filter ?? app });
        return { ...legacy, engine: "legacy" };
      }

      try {
        const bg = await deps.cua.listWindows({
          app,
          pid,
          onScreenOnly,
          includeApps,
          session
        });
        if (bg.ok) {
          const structured =
            (bg.windows.structuredContent as { windows?: unknown[] } | undefined) ??
            (bg.windows.parsedText as { windows?: unknown[] } | undefined);
          const rawList = Array.isArray(structured?.windows) ? structured.windows : [];
          let normalized = rawList
            .filter((w): w is Record<string, unknown> => Boolean(w && typeof w === "object"))
            .map(w => ({
              id: w.window_id as number | string,
              windowId: w.window_id as number | string,
              title: typeof w.title === "string" ? w.title : "",
              processName: typeof w.app_name === "string" ? w.app_name : "",
              pid: typeof w.pid === "number" ? w.pid : undefined,
              bounds: w.bounds,
              isOnScreen: typeof w.is_on_screen === "boolean" ? w.is_on_screen : undefined,
              minimized: typeof w.minimized === "boolean" ? w.minimized : undefined,
              zIndex: typeof w.z_index === "number" ? w.z_index : null
            }));
          if (filter) {
            const needle = filter.toLowerCase();
            normalized = normalized.filter(
              w =>
                w.title.toLowerCase().includes(needle) ||
                w.processName.toLowerCase().includes(needle)
            );
          }
          return {
            ok: true,
            engine: "background",
            windows: normalized,
            ...(bg.apps ? { apps: bg.apps.structuredContent ?? bg.apps.parsedText ?? bg.apps.text } : {})
          };
        }
      } catch (err) {
        if (params.engine === "background") {
          throw err;
        }
      }

      const fallback = await deps.desktopListWindows({ filter: filter ?? app });
      return { ...fallback, engine: "legacy" };
    }

    case "desktop.focus_window": {
      const id = typeof params.id === "number" || typeof params.id === "string" ? params.id : undefined;
      const title = typeof params.title === "string" ? params.title : undefined;
      const processName = typeof params.processName === "string" ? params.processName : undefined;
      const focusResult = await deps.desktopFocusWindow({ id, title, processName });
      deps.triggerCaptureBurst?.(1_500);
      return focusResult;
    }

    case "desktop.status":
    case "cua.status": {
      return deps.cua.status({
        includeHealthReport: params.includeHealthReport === true,
        includeTools: params.includeActions === true || params.includeTools === true,
        includeActionSchemas: params.includeActionSchemas === true
      });
    }

    case "desktop.inspect_window":
    case "cua.window_state": {
      const pid = typeof params.pid === "number" ? Math.trunc(params.pid) : NaN;
      const windowId = typeof params.windowId === "number" ? Math.trunc(params.windowId) : NaN;
      if (!Number.isInteger(pid) || pid < 1) throw new Error("pid must be a positive integer");
      if (!Number.isInteger(windowId)) throw new Error("windowId must be an integer");
      const annotate = params.annotate === true;
      const stateRes = await deps.cua.windowState({
        pid,
        windowId,
        includeScreenshot:
          annotate ? true : typeof params.includeScreenshot === "boolean" ? params.includeScreenshot : undefined,
        includeAccessibilityTree:
          annotate
            ? true
            : typeof params.includeAccessibilityTree === "boolean"
              ? params.includeAccessibilityTree
              : undefined,
        treeFormat: typeof params.treeFormat === "string" && params.treeFormat ? params.treeFormat : undefined,
        query: typeof params.query === "string" && params.query ? params.query : undefined,
        since:
          params.since === null
            ? null
            : typeof params.since === "string" && params.since
              ? params.since
              : undefined,
        maxElements: typeof params.maxElements === "number" ? Math.trunc(params.maxElements) : undefined,
        maxDepth: typeof params.maxDepth === "number" ? Math.trunc(params.maxDepth) : undefined,
        maxImageDimension:
          typeof params.maxImageDimension === "number" ? Math.trunc(params.maxImageDimension) : undefined,
        session: typeof params.session === "string" && params.session ? params.session : undefined
      });
      if (annotate && stateRes.ok && stateRes.images && stateRes.images.length > 0) {
        const firstImg = stateRes.images[0];
        const dims = deps.getImageDimensionsFromBase64(firstImg.data, firstImg.mimeType);
        const treeSource = stateRes.structuredContent ?? stateRes.parsedText;
        if (dims.width && dims.height && treeSource) {
          const boxes = deps.extractAnnotatableBoxes(treeSource, dims.width, dims.height);
          if (boxes.length > 0) {
            const overlaid = await deps.annotateImageWithBoxes(firstImg.data, firstImg.mimeType, boxes);
            if (overlaid.annotated) {
              const updatedImages = [...stateRes.images];
              updatedImages[0] = {
                data: overlaid.base64,
                mimeType: overlaid.mimeType,
                bytes: Buffer.byteLength(overlaid.base64, "base64")
              };
              return {
                ...stateRes,
                images: updatedImages,
                annotatedElements: boxes
              };
            }
          }
        }
      }
      return stateRes;
    }

    case "desktop.verify_window":
    case "cua.verify_state": {
      const pid = typeof params.pid === "number" ? Math.trunc(params.pid) : NaN;
      const windowId = typeof params.windowId === "number" ? Math.trunc(params.windowId) : NaN;
      if (!Number.isInteger(pid) || pid < 1) throw new Error("pid must be a positive integer");
      if (!Number.isInteger(windowId)) throw new Error("windowId must be an integer");
      const expectList = Array.isArray(params.expect)
        ? params.expect.filter(
            (item): item is Record<string, unknown> =>
              Boolean(item && typeof item === "object" && !Array.isArray(item))
          )
        : [];
      return deps.cua.verifyState({
        pid,
        windowId,
        expect: expectList,
        includeScreenshot:
          typeof params.includeScreenshot === "boolean" ? params.includeScreenshot : undefined,
        stableSamples:
          typeof params.stableSamples === "number" ? Math.trunc(params.stableSamples) : undefined,
        timeoutMs: typeof params.timeoutMs === "number" ? Math.trunc(params.timeoutMs) : undefined,
        session: typeof params.session === "string" && params.session ? params.session : undefined
      });
    }

    case "desktop.set_value":
    case "cua.set_value": {
      const pid = typeof params.pid === "number" ? Math.trunc(params.pid) : NaN;
      if (!Number.isInteger(pid) || pid < 1) throw new Error("pid must be a positive integer");
      const elementToken = requiredString(params, "elementToken");
      const value =
        typeof params.value === "string"
          ? params.value
          : (() => { throw new Error("value is required"); })();
      const deliveryMode =
        params.deliveryMode === "background" || params.deliveryMode === "foreground"
          ? params.deliveryMode
          : undefined;
      return deps.cua.setValue({
        pid,
        windowId: typeof params.windowId === "number" ? Math.trunc(params.windowId) : undefined,
        elementToken,
        value,
        deliveryMode,
        session: typeof params.session === "string" && params.session ? params.session : undefined
      });
    }

    case "desktop.invoke_menu":
    case "cua.invoke_menu": {
      const pid = typeof params.pid === "number" ? Math.trunc(params.pid) : NaN;
      const windowId = typeof params.windowId === "number" ? Math.trunc(params.windowId) : NaN;
      if (!Number.isInteger(pid) || pid < 1) throw new Error("pid must be a positive integer");
      if (!Number.isInteger(windowId)) throw new Error("windowId must be an integer");
      const menuPath = Array.isArray(params.path)
        ? params.path.filter((item): item is string => typeof item === "string" && item.length > 0)
        : [];
      const deliveryMode =
        params.deliveryMode === "background" || params.deliveryMode === "foreground"
          ? params.deliveryMode
          : undefined;
      return deps.cua.invokeMenu({
        pid,
        windowId,
        path: menuPath,
        deliveryMode,
        session: typeof params.session === "string" && params.session ? params.session : undefined
      });
    }

    case "desktop.run_steps":
    case "cua.run_steps": {
      const steps = Array.isArray(params.steps)
        ? params.steps.filter(
            (item): item is Record<string, unknown> =>
              Boolean(item && typeof item === "object" && !Array.isArray(item))
          )
        : [];
      const deliveryMode =
        params.deliveryMode === "background" || params.deliveryMode === "foreground"
          ? params.deliveryMode
          : undefined;
      const observe =
        params.observe && typeof params.observe === "object" && !Array.isArray(params.observe)
          ? (params.observe as Record<string, unknown>)
          : undefined;
      const res = await deps.cua.runSteps({
        steps,
        app: typeof params.app === "string" && params.app ? params.app : undefined,
        window: typeof params.window === "string" && params.window ? params.window : undefined,
        pid: typeof params.pid === "number" ? Math.trunc(params.pid) : undefined,
        windowId: typeof params.windowId === "number" ? Math.trunc(params.windowId) : undefined,
        deliveryMode,
        foregroundFallback:
          typeof params.foregroundFallback === "boolean" ? params.foregroundFallback : undefined,
        delayMs: typeof params.delayMs === "number" ? Math.trunc(params.delayMs) : undefined,
        observe,
        session: typeof params.session === "string" && params.session ? params.session : undefined,
        timeoutMs: typeof params.timeoutMs === "number" ? Math.trunc(params.timeoutMs) : undefined
      });
      deps.triggerCaptureBurst?.(2_000);
      return res;
    }

    case "desktop.run_script":
    case "cua.run_script": {
      const script = requiredString(params, "script");
      return deps.cua.runScript({
        script,
        timeoutMs: typeof params.timeoutMs === "number" ? Math.trunc(params.timeoutMs) : undefined,
        maxCalls: typeof params.maxCalls === "number" ? Math.trunc(params.maxCalls) : undefined,
        session: typeof params.session === "string" && params.session ? params.session : undefined
      });
    }

    case "desktop.action":
    case "cua.call": {
      const tool =
        typeof params.action === "string" && params.action
          ? params.action
          : requiredString(params, "tool");
      const args =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      return deps.cua.rawCall({
        tool,
        arguments: args,
        timeoutMs: typeof params.timeoutMs === "number" ? Math.trunc(params.timeoutMs) : undefined
      });
    }

    default:
      throw new Error(`Unsupported agent method: ${method}`);
  }
}
