import "server-only";

import { fal } from "@fal-ai/client";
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

interface FalFileReference {
  url?: string | null;
  content_type?: string | null;
  file_name?: string | null;
  file_size?: number | null;
}

interface FalTrellis2Output {
  model_glb?: FalFileReference | null;
}

interface FalQueueLog {
  message?: string | null;
}

interface FalQueueUpdate {
  status: string;
  logs?: FalQueueLog[] | null;
}

const TRELLIS_MODEL = "fal-ai/trellis-2";
const TRELLIS_TIMEOUT_MS = 240000;
const TRELLIS_RESOLUTION = 1024;
const TRELLIS_TEXTURE_SIZE = 1024;

let falConfigured = false;

function getFalKey() {
  const falKey = process.env.FAL_KEY?.trim();
  if (!falKey) {
    throw new Error("Missing FAL_KEY for TRELLIS.2 generation.");
  }

  if (falKey === "your_fal_api_key_here") {
    throw new Error("FAL_KEY is still set to the placeholder value.");
  }

  return falKey;
}

function ensureFalConfigured() {
  if (falConfigured) {
    return;
  }

  fal.config({
    credentials: getFalKey(),
  });
  falConfigured = true;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`TRELLIS.2 request timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function downloadGlb(modelGlb: FalFileReference | null | undefined) {
  const glbUrl = modelGlb?.url?.trim();
  if (!glbUrl) {
    throw new Error("TRELLIS.2 did not return a downloadable GLB output.");
  }

  const response = await fetch(glbUrl, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(
      `Failed to download TRELLIS.2 GLB: ${response.status} ${response.statusText}`,
    );
  }

  return {
    glbUrl,
    buffer: Buffer.from(await response.arrayBuffer()),
    mimeType: response.headers.get("content-type")
      || modelGlb?.content_type
      || "model/gltf-binary",
    fileSize: modelGlb?.file_size ?? null,
  };
}

export async function generateModel3d(
  options: GenerateModel3dOptions,
): Promise<Model3dGenerationResult> {
  const startedAt = Date.now();
  ensureFalConfigured();

  const response = await withTimeout(
    fal.subscribe(TRELLIS_MODEL, {
      input: {
        image_url: options.imageUrl,
        ss_guidance_strength: 8.5,
        ss_sampling_steps: 16,
        shape_slat_guidance_strength: 3,
        shape_slat_sampling_steps: 16,
        tex_slat_sampling_steps: 16,
        resolution: TRELLIS_RESOLUTION,
        texture_size: TRELLIS_TEXTURE_SIZE,
      },
      logs: true,
      onQueueUpdate(update) {
        const queueUpdate = update as FalQueueUpdate;
        if (queueUpdate.status !== "IN_PROGRESS") {
          return;
        }

        for (const log of queueUpdate.logs ?? []) {
          const message = log.message?.trim();
          if (message) {
            console.log(`[TRELLIS.2] ${message}`);
          }
        }
      },
    }),
    options.timeoutMs ?? TRELLIS_TIMEOUT_MS,
  );

  const output = (response.data ?? null) as FalTrellis2Output | null;
  const downloaded = await downloadGlb(output?.model_glb);
  console.log(
    `[TRELLIS.2] GLB generated: ${downloaded.glbUrl}${downloaded.fileSize ? ` (${downloaded.fileSize} bytes)` : ""}`,
  );

  const model3dUrl = await uploadToR2(
    downloaded.buffer,
    `route-g/${options.planId}/model-${Date.now()}.glb`,
    downloaded.mimeType,
  );

  return {
    model3dUrl,
    source: TRELLIS_MODEL,
    processingTimeMs: Date.now() - startedAt,
  };
}
