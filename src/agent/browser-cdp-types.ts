export type CdpRecord = Record<string, unknown>;

export type CdpEventListener = (params: CdpRecord) => void;

export interface CdpFrameTreeNode {
  frame: { id: string; name?: string; url: string };
  childFrames?: CdpFrameTreeNode[];
}

export interface CdpEvalRemoteObject {
  type?: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  objectId?: string;
}

export interface CdpExceptionDetails {
  text?: string;
  exception?: { description?: string; value?: unknown };
}

export interface CdpResponse {
  result?: CdpEvalRemoteObject;
  object?: { objectId?: string };
  exceptionDetails?: CdpExceptionDetails;
  frameTree?: CdpFrameTreeNode;
  contentSize?: { width: number; height: number };
  cssContentSize?: { width: number; height: number };
  executionContextId?: number;
  data?: string;
  targetId?: string;
  sessionId?: string;
  targetInfos?: Array<{
    targetId?: string;
    type?: string;
    title?: string;
    url?: string;
  }>;
  cookies?: Array<Record<string, unknown>>;
  root?: { nodeId?: number };
  nodeId?: number;
  backendNodeId?: number;
  model?: { content?: number[] };
  body?: string;
  base64Encoded?: boolean;
  frameId?: string;
  errorText?: string;
  nodes?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export type CdpSendFn = (
  method: string,
  params?: CdpRecord,
  timeoutMs?: number,
  sessionId?: string
) => Promise<CdpResponse>;

export type CdpSendRawFn = (
  method: string,
  params?: CdpRecord,
  timeoutMs?: number,
  sessionId?: string
) => Promise<CdpResponse>;

export function asCdpRecord(value: unknown): CdpRecord {
  return value && typeof value === "object" ? (value as CdpRecord) : {};
}
