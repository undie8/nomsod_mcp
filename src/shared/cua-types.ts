export type CuaDeliveryMode = "background" | "foreground";

export type CuaClickAction = "click" | "double_click" | "right_click";

export interface CuaImageBlock {
  data: string;
  mimeType: string;
  bytes: number;
}

export interface CuaToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface CuaToolCallResult {
  ok: boolean;
  tool: string;
  isError: boolean;
  text: string;
  parsedText?: unknown;
  structuredContent?: unknown;
  images: CuaImageBlock[];
  durationMs: number;
  error?: string;
}

export interface CuaStatusParams {
  includeHealthReport?: boolean;
  includeTools?: boolean;
  includeActionSchemas?: boolean;
}

export interface CuaStatusResult {
  ok: boolean;
  enabled: boolean;
  installed: boolean;
  connected: boolean;
  platform: NodeJS.Platform;
  arch: string;
  binaryPath: string | null;
  socket: string | null;
  serverInfo?: {
    name?: string;
    version?: string;
  };
  cliVersion?: string | null;
  permissions?: CuaToolCallResult;
  healthReport?: CuaToolCallResult;
  toolCount?: number;
  tools?: Array<{
    name: string;
    summary?: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
  }>;
  installHint?: string;
  error?: string;
}

export interface CuaListWindowsParams {
  app?: string;
  pid?: number;
  onScreenOnly?: boolean;
  includeApps?: boolean;
  session?: string;
}

export interface CuaListWindowsResult {
  ok: boolean;
  windows: CuaToolCallResult;
  apps?: CuaToolCallResult;
  error?: string;
}

export interface CuaWindowStateParams {
  pid: number;
  windowId: number;
  includeScreenshot?: boolean;
  includeAccessibilityTree?: boolean;
  treeFormat?: string;
  query?: string;
  since?: string | null;
  maxElements?: number;
  maxDepth?: number;
  maxImageDimension?: number;
  session?: string;
}

export interface CuaVerifyStateParams {
  pid: number;
  windowId: number;
  expect: Array<Record<string, unknown>>;
  includeScreenshot?: boolean;
  stableSamples?: number;
  timeoutMs?: number;
  session?: string;
}

export interface CuaClickParams {
  pid?: number;
  windowId?: number;
  targetKind?: "window" | "desktop";
  elementToken?: string;
  x?: number;
  y?: number;
  action?: CuaClickAction;
  button?: "left" | "right" | "middle";
  deliveryMode?: CuaDeliveryMode;
  session?: string;
}

export interface CuaTypeTextParams {
  text: string;
  pid?: number;
  windowId?: number;
  elementToken?: string;
  deliveryMode?: CuaDeliveryMode;
  session?: string;
}

export interface CuaKeyPressParams {
  key: string;
  modifiers?: Array<"ctrl" | "alt" | "shift" | "cmd" | "meta">;
  pid?: number;
  windowId?: number;
  elementToken?: string;
  deliveryMode?: CuaDeliveryMode;
  session?: string;
}

export interface CuaMoveCursorParams {
  x: number;
  y: number;
  pid?: number;
  windowId?: number;
  deliveryMode?: CuaDeliveryMode;
  session?: string;
}

export interface CuaSetValueParams {
  pid: number;
  elementToken: string;
  value: string;
  windowId?: number;
  deliveryMode?: CuaDeliveryMode;
  session?: string;
}

export interface CuaInvokeMenuParams {
  pid: number;
  windowId: number;
  path: string[];
  deliveryMode?: CuaDeliveryMode;
  session?: string;
}

export interface CuaRunStepsParams {
  steps: Array<Record<string, unknown>>;
  app?: string;
  window?: string;
  pid?: number;
  windowId?: number;
  deliveryMode?: CuaDeliveryMode;
  foregroundFallback?: boolean;
  delayMs?: number;
  observe?: Record<string, unknown>;
  session?: string;
  timeoutMs?: number;
}

export interface CuaRunScriptParams {
  script: string;
  timeoutMs?: number;
  maxCalls?: number;
  session?: string;
}

export interface CuaRawCallParams {
  tool: string;
  arguments?: Record<string, unknown>;
  timeoutMs?: number;
}
