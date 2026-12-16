import { z } from "zod";

export const semanticTargetSchema = z.object({
  selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref."),
  text: z.string().min(1).max(500).optional().describe("Visible text content to match (max 500 chars)."),
  role: z.string().min(1).max(64).optional().describe("ARIA role to match (e.g. 'button', 'textbox', 'link')."),
  label: z.string().min(1).max(500).optional().describe("Accessible label or aria-label to match (max 500 chars)."),
  placeholder: z.string().min(1).max(500).optional().describe("Input placeholder text to match (max 500 chars)."),
  exact: z.boolean().optional().describe("If true, require exact text/label match instead of substring."),
  index: z.number().int().min(0).max(500).optional().describe("Zero-based match index when multiple elements match (0-500).")
});

export const frameTargetSchema = z.union([z.string().min(1).max(500), z.number().int().min(0).max(100)]);

export const browserStepSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("navigate").describe("Navigate the active tab to a URL."),
    url: z.string().min(1).max(8192).describe("Destination URL (max 8192 chars)."),
    timeoutMs: z.number().int().min(100).max(300_000).optional().describe("Navigation timeout in ms (100-300000).")
  }),
  z.object({
    action: z.literal("click").describe("Click an element or viewport coordinate."),
    selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref."),
    target: semanticTargetSchema.optional().describe("Semantic target matcher (text/role/label/placeholder)."),
    frame: frameTargetSchema.optional().describe("Target iframe selector/URL substring or zero-based index (0-100)."),
    x: z.number().optional().describe("Optional viewport X coordinate in CSS pixels."),
    y: z.number().optional().describe("Optional viewport Y coordinate in CSS pixels."),
    button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button ('left', 'right', or 'middle')."),
    clickCount: z.number().int().min(1).max(3).optional().describe("Click count (1-3, default 1)."),
    synthetic: z.boolean().optional().describe("If true, dispatch DOM click() instead of trusted CDP pointer input."),
    force: z.boolean().optional().describe("If true, bypass occlusion hit-testing, disabled, and 0x0 box checks."),
    actionTimeoutMs: z.number().int().min(0).max(15_000).optional().describe("Actionability polling timeout in ms (0-15000, default 1200)."),
    timeoutMs: z.number().int().min(100).max(300_000).optional().describe("Element wait timeout in ms (100-300000).")
  }),
  z.object({
    action: z.literal("clickAt").describe("Click explicit viewport coordinates."),
    x: z.number().describe("Viewport X coordinate in CSS pixels."),
    y: z.number().describe("Viewport Y coordinate in CSS pixels."),
    button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button ('left', 'right', or 'middle')."),
    clickCount: z.number().int().min(1).max(3).optional().describe("Click count (1-3, default 1).")
  }),
  z.object({
    action: z.literal("type").describe("Type text into an input or contenteditable element."),
    selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref."),
    target: semanticTargetSchema.optional().describe("Semantic target matcher."),
    frame: frameTargetSchema.optional().describe("Target iframe selector/URL substring or zero-based index."),
    text: z.string().max(100_000).describe("Text to enter (max 100000 chars)."),
    clearFirst: z.boolean().optional().describe("If true, clear existing field value before typing."),
    pressEnter: z.boolean().optional().describe("If true, press Enter after typing."),
    inputMode: z.enum(["auto", "insertText", "dom"]).optional().describe("Typing strategy ('auto', 'insertText', or 'dom')."),
    force: z.boolean().optional().describe("If true, bypass visibility, disabled, and bounding-box stability checks."),
    actionTimeoutMs: z.number().int().min(0).max(15_000).optional().describe("Actionability polling timeout in ms (0-15000, default 1200).")
  }),
  z.object({
    action: z.literal("keypress").describe("Send a keyboard key or shortcut."),
    key: z.string().min(1).describe("Key name (e.g. 'Enter', 'Escape', 'Tab', 'F5', 'Home', 'a')."),
    modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift", "Mod", "Primary"])).optional().describe("Optional modifier keys held during keypress ('Mod'/'Primary' resolves to Meta on macOS, Control elsewhere).")
  }),
  z.object({
    action: z.literal("hover").describe("Move the pointer over an element."),
    selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref."),
    target: semanticTargetSchema.optional().describe("Semantic target matcher."),
    frame: frameTargetSchema.optional().describe("Target iframe selector/URL substring or zero-based index (0-100)."),
    force: z.boolean().optional().describe("If true, bypass visibility checks."),
    actionTimeoutMs: z.number().int().min(0).max(15_000).optional().describe("Actionability polling timeout in ms (0-15000).")
  }),
  z.object({
    action: z.literal("drag").describe("Drag from a source element/coordinates to a destination element/coordinates via CDP pointer events."),
    fromSelector: z.string().min(1).optional().describe("Source CSS selector or @eN ref."),
    fromTarget: semanticTargetSchema.optional().describe("Source semantic target matcher."),
    toSelector: z.string().min(1).optional().describe("Destination CSS selector or @eN ref."),
    toTarget: semanticTargetSchema.optional().describe("Destination semantic target matcher."),
    fromX: z.number().optional().describe("Optional start viewport X coordinate."),
    fromY: z.number().optional().describe("Optional start viewport Y coordinate."),
    toX: z.number().optional().describe("Optional end viewport X coordinate."),
    toY: z.number().optional().describe("Optional end viewport Y coordinate."),
    steps: z.number().int().min(1).max(40).optional().describe("Interpolated mouseMoved steps during drag (1-40, default 8).")
  }),
  z.object({
    action: z.literal("scroll").describe("Scroll the page or a scrollable container."),
    selector: z.string().min(1).optional().describe("Optional container CSS selector or @eN ref."),
    target: semanticTargetSchema.optional().describe("Optional semantic target matcher for scroll container."),
    frame: frameTargetSchema.optional().describe("Target iframe selector/URL substring or zero-based index (0-100)."),
    direction: z.enum(["up", "down", "left", "right"]).optional().describe("Scroll direction ('up', 'down', 'left', or 'right')."),
    amount: z.number().int().min(10).max(10_000).optional().describe("Scroll distance in pixels (10-10000)."),
    deltaX: z.number().optional().describe("Explicit horizontal scroll delta in pixels."),
    deltaY: z.number().optional().describe("Explicit vertical scroll delta in pixels."),
    useMouseWheel: z.boolean().optional().describe("If true, dispatch CDP Input.dispatchMouseEvent mouseWheel instead of scrollBy.")
  }),
  z.object({
    action: z.literal("select").describe("Select an option in a <select> element."),
    selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref."),
    target: semanticTargetSchema.optional().describe("Semantic target matcher."),
    frame: frameTargetSchema.optional().describe("Target iframe selector/URL substring or zero-based index (0-100)."),
    value: z.string().optional().describe("Option value attribute to select."),
    label: z.string().optional().describe("Visible option label text to select."),
    force: z.boolean().optional().describe("If true, bypass visibility, disabled, and bounding-box stability checks."),
    actionTimeoutMs: z.number().int().min(0).max(15_000).optional().describe("Actionability polling timeout in ms (0-15000, default 1200).")
  }),
  z.object({
    action: z.literal("wait").describe("Wait for a selector, text, URL, network idle, or sleep duration."),
    selector: z.string().min(1).optional().describe("CSS selector or @eN ref to wait for."),
    target: semanticTargetSchema.optional().describe("Semantic target matcher to wait for."),
    frame: frameTargetSchema.optional().describe("Target iframe selector/URL substring or zero-based index (0-100)."),
    text: z.string().min(1).max(500).optional().describe("Visible text substring to wait to appear (max 500 chars)."),
    textGone: z.string().min(1).max(500).optional().describe("Visible text substring to wait to disappear (max 500 chars)."),
    urlContains: z.string().min(1).max(1024).optional().describe("URL substring to wait for (max 1024 chars)."),
    hidden: z.boolean().optional().describe("If true, wait until the target element is hidden or detached."),
    visible: z.boolean().optional().describe("If true, require the target element to be visible."),
    networkIdleMs: z.number().int().min(100).max(15_000).optional().describe("Wait until network is idle for this duration in ms (100-15000)."),
    timeoutMs: z.number().int().min(200).max(30_000).optional().describe("Condition wait timeout in ms (200-30000)."),
    sleepMs: z.number().int().min(10).max(15_000).optional().describe("Fixed sleep duration in ms (10-15000).")
  }),
  z.object({
    action: z.literal("upload").describe("Attach local files to a file input or chooser."),
    selector: z.string().min(1).optional().describe("CSS selector or @eN ref for <input type=file>."),
    target: semanticTargetSchema.optional().describe("Semantic target matcher for <input type=file>."),
    frame: frameTargetSchema.optional().describe("Target iframe selector/URL substring or zero-based index (0-100)."),
    triggerSelector: z.string().min(1).optional().describe("CSS selector or @eN ref of button that opens a file chooser."),
    triggerTarget: semanticTargetSchema.optional().describe("Semantic target matcher of button that opens a file chooser."),
    files: z.array(z.string().min(1).max(4096)).min(1).max(20).describe("1-20 absolute local file paths on the target computer."),
    timeoutMs: z.number().int().min(500).max(30_000).optional().describe("File chooser wait timeout in ms (500-30000).")
  })
]);
