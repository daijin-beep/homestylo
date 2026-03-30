import "server-only";

import { runPredictionWithRetry } from "@/lib/api/replicate";
import { extractOutputCandidate } from "@/lib/api/replicateUtils";
import { uploadToR2 } from "@/lib/api/r2";

export interface GenerateModel3dOptions {
  imageUrl: string;
  planId: string;
  timeoutMs?: number;
}

export interface Model3dGenerationResult {
  model3dUrl: string;
  source: string;
  processingTimeMs: number;
}

const TRELLIS_MODEL = process.env.TRELLIS_MODEL_ID?.trim() || "firtoz/trellis";
const TRELLIS_OUTPUT_KEYS = [
  "model_file",
  "model",
  "model_url",
  "glb",
  "glb_url",
  "mesh",
  "mesh_url",
  "output_model",
  "output",
  "result",
  "data",
  "file",
  "files",
  "url",
];

export async function generateModel3d(
  options: GenerateModel3dOptions,
): Promise<Model3dGenerationResult> {
  const startedAt = Date.now();
  const output = await runPredictionWithRetry(
    TRELLIS_MODEL,
    {
      images: [options.imageUrl],
      texture_size: 2048,
      mesh_simplify: 0.98,
      generate_color: true,
      generate_model: true,
      generate_normal: true,
      ss_sampling_steps: 16,
      slat_sampling_steps: 16,
      ss_guidance_strength: 8.5,
      slat_guidance_strength: 3,
    },
    {
      timeout: options.timeoutMs ?? 240000,
      maxRetries: 1,
    },
  );

  const candidate = extractOutputCandidate(output, TRELLIS_OUTPUT_KEYS);
  if (!candidate) {
    throw new Error("TRELLIS did not return a downloadable GLB output.");
  }

  let modelBuffer: Buffer;
  let mimeType = candidate.mimeType || "model/gltf-binary";

  if (candidate.url) {
    const response = await fetch(candidate.url, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(
        `Failed to download TRELLIS GLB: ${response.status} ${response.statusText}`,
      );
    }

    const arrayBuffer = await response.arrayBuffer();
    modelBuffer = Buffer.from(arrayBuffer);
    mimeType = response.headers.get("content-type") || mimeType;
  } else if (candidate.base64) {
    modelBuffer = Buffer.from(candidate.base64, "base64");
  } else {
    throw new Error("TRELLIS output did not contain GLB data.");
  }

  const model3dUrl = await uploadToR2(
    modelBuffer,
    `route-g/${options.planId}/model-${Date.now()}.glb`,
    mimeType,
  );

  return {
    model3dUrl,
    source: TRELLIS_MODEL,
    processingTimeMs: Date.now() - startedAt,
  };
}
