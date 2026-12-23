export type LayerType = "raster" | "mask" | "patch" | "text" | "adjustment";

export type BlendMode = "normal" | "multiply" | "screen" | "overlay" | "soft_light";

export type ExecutionMode = "server" | "local_webgpu" | "auto";

export interface AffineTransform {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

export interface Offset {
  x: number;
  y: number;
}

export interface BoundingBox {
  width: number;
  height: number;
}

export interface Provenance {
  jobId: string;
  model: string;
  modelVersion: string;
  executionMode: ExecutionMode;
}

export interface AssetRef {
  id: string;
  mimeType: "image/png" | "image/webp" | "image/jpeg";
  width: number;
  height: number;
  sha256: string;
  storage: "ephemeral_remote" | "local_opfs" | "memory";
  expiresAt?: string;
}

export interface Layer {
  id: string;
  type: LayerType;
  name: string;
  visible: boolean;
  locked: boolean;
  opacity: number;
  blendMode: BlendMode;
  transform: AffineTransform;
  offset: Offset;
  boundingBox: BoundingBox;
  assetId: string;
  maskLayerId?: string;
  provenance?: Provenance;
}

export interface LayeredDocument {
  schemaVersion: "1.0";
  id: string;
  canvas: {
    width: number;
    height: number;
    colorSpace: "srgb";
    dpi: number;
  };
  activeLayerId: string | null;
  historyCursor: number;
  assets: Record<string, AssetRef>;
  layers: Layer[];
}

export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface NormalizedRoi {
  x: number;
  y: number;
  width: number;
  height: number;
}
