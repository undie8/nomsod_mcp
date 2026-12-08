export interface ReadImageParams {
  path: string;
}

export interface ImageResult {
  base64: string;
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
}

export interface DesktopGeometry {
  originX: number;
  originY: number;
  desktopWidth: number;
  desktopHeight: number;
  imageWidth: number;
  imageHeight: number;
  scaleX: number;
  scaleY: number;
}

export interface ScreenshotParams {
  screenMode?: "primary" | "virtual";
  maxEdge?: number;
  format?: "png" | "jpeg";
  quality?: number;
}

export interface ScreenshotResult extends ImageResult {
  capturedAt: number;
  desktopGeometry?: DesktopGeometry;
  desktopName?: string;
  secureDesktop?: boolean;
  viaBootAgentBridge?: boolean;
}
