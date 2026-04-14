import "server-only";

import { createHash } from "node:crypto";
import sharp from "sharp";
import { analyzeImage } from "@/lib/api/claude";
import { runPredictionWithRetry } from "@/lib/api/replicate";
import { downloadModelOutput } from "@/lib/api/replicateUtils";
import { uploadToR2 } from "@/lib/api/r2";
import type { NormalizedBoundingBox, PrepareValidation } from "@/lib/types";

type ProductImageClassification = "white_bg" | "scene" | "multi_angle" | "other";
type ProductPosition = "left" | "center" | "right" | null;

interface FrontViewRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ClassificationResponse {
  type: ProductImageClassification;
  description: string;
  product_position: ProductPosition;
  front_view_region: FrontViewRegion | null;
}

interface PrepareValidationResponse {
  singleSubject: boolean;
  primaryItem: string;
  extraObjects: string[];
  boundingBox: NormalizedBoundingBox | null;
}

interface ModelConfig {
  model: string;
  buildInput: (imageUrl: string, prompt?: string) => Record<string, unknown>;
}

export interface PreprocessProductImageOptions {
  category?: string | null;
  existingExtractedImageUrl?: string | null;
}

export interface PreprocessResult {
  success: boolean;
  extractedImageUrl: string | null;
  classification: ProductImageClassification;
  needsManualCrop: boolean;
  processingTimeMs: number;
  fallbackReason: string | null;
  mainSubjectBbox: NormalizedBoundingBox | null;
  extractedImageHash: string | null;
  cropApplied: boolean;
  invalidatesModel3dCache: boolean;
  prepareValidation: PrepareValidation;
}

const CLASSIFICATION_SYSTEM_PROMPT =
  "You classify furniture/product images for downstream cutout extraction. Return only valid JSON.";

const CLASSIFICATION_USER_PROMPT = `
Analyze this product image and classify it:
1. "white_bg" - Product on white/solid background, clean cutout possible
2. "scene" - Product in a room scene with other furniture/decor
3. "multi_angle" - Multiple views of the product in one image
4. "other" - None of the above

If "scene", describe the product's approximate position (left/center/right) and what it is.
If "multi_angle", identify which sub-image shows the front view.

Respond in JSON: {
  "type": "white_bg"|"scene"|"multi_angle"|"other",
  "description": "...",
  "product_position": "left"|"center"|"right"|null,
  "front_view_region": { "x": 0, "y": 0, "w": 1, "h": 1 } | null
}
`.trim();

const PREPARE_VALIDATION_SYSTEM_PROMPT =
  "You validate furniture product images before 3D reconstruction. Return only valid JSON.";

const BACKGROUND_REMOVAL_MODELS: ModelConfig[] = [
  {
    model: "bria/remove-background",
    buildInput: (imageUrl) => ({
      image: imageUrl,
    }),
  },
  {
    model: "lucataco/remove-bg",
    buildInput: (imageUrl) => ({
      image: imageUrl,
    }),
  },
];

const SCENE_SEGMENTATION_MODELS: ModelConfig[] = [...BACKGROUND_REMOVAL_MODELS];

const DEFAULT_IMAGE_HEADERS = {
  Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
} satisfies Record<string, string>;

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function computeBufferHash(buffer: Buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function extractJson(raw: string) {
  const fenced = raw.match(/```json\s*([\s\S]*?)\s*```/i);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }

  const firstBrace = raw.indexOf("{");
  const lastBrace = raw.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return raw.slice(firstBrace, lastBrace + 1).trim();
  }

  return raw.trim();
}

function normalizeBbox(raw: Partial<NormalizedBoundingBox> | null | undefined) {
  if (
    !raw
    || typeof raw.x !== "number"
    || typeof raw.y !== "number"
    || typeof raw.w !== "number"
    || typeof raw.h !== "number"
  ) {
    return null;
  }

  return {
    x: clamp(raw.x, 0, 1),
    y: clamp(raw.y, 0, 1),
    w: clamp(raw.w, 0.08, 1),
    h: clamp(raw.h, 0.08, 1),
    confidence:
      typeof raw.confidence === "number" ? clamp(raw.confidence, 0, 1) : undefined,
  } satisfies NormalizedBoundingBox;
}

function parseClassification(raw: string): ClassificationResponse {
  try {
    const parsed = JSON.parse(extractJson(raw)) as Partial<ClassificationResponse>;
    const type: ProductImageClassification =
      parsed.type === "white_bg"
      || parsed.type === "scene"
      || parsed.type === "multi_angle"
      || parsed.type === "other"
        ? parsed.type
        : "other";

    const position: ProductPosition =
      parsed.product_position === "left"
      || parsed.product_position === "center"
      || parsed.product_position === "right"
        ? parsed.product_position
        : null;

    const region =
      parsed.front_view_region
      && typeof parsed.front_view_region.x === "number"
      && typeof parsed.front_view_region.y === "number"
      && typeof parsed.front_view_region.w === "number"
      && typeof parsed.front_view_region.h === "number"
        ? {
            x: clamp(parsed.front_view_region.x, 0, 1),
            y: clamp(parsed.front_view_region.y, 0, 1),
            w: clamp(parsed.front_view_region.w, 0.05, 1),
            h: clamp(parsed.front_view_region.h, 0.05, 1),
          }
        : null;

    return {
      type,
      description: typeof parsed.description === "string" ? parsed.description.trim() : "",
      product_position: position,
      front_view_region: region,
    };
  } catch {
    return {
      type: "other",
      description: "",
      product_position: null,
      front_view_region: null,
    };
  }
}

function parsePrepareValidation(raw: string): PrepareValidationResponse {
  try {
    const parsed = JSON.parse(extractJson(raw)) as Record<string, unknown>;
    const rawBoundingBox = parsed.bounding_box as Record<string, unknown> | undefined;
    const normalizedBoundingBox = normalizeBbox(
      rawBoundingBox
        ? {
            x: typeof rawBoundingBox.x === "number" ? rawBoundingBox.x : undefined,
            y: typeof rawBoundingBox.y === "number" ? rawBoundingBox.y : undefined,
            w: typeof rawBoundingBox.width === "number" ? rawBoundingBox.width : undefined,
            h: typeof rawBoundingBox.height === "number" ? rawBoundingBox.height : undefined,
          }
        : null,
    );

    return {
      singleSubject: parsed.single_subject === true,
      primaryItem:
        typeof parsed.primary_item === "string" ? parsed.primary_item.trim() : "",
      extraObjects: Array.isArray(parsed.extra_objects)
        ? parsed.extra_objects
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean)
        : [],
      boundingBox: normalizedBoundingBox,
    };
  } catch {
    return {
      singleSubject: false,
      primaryItem: "",
      extraObjects: [],
      boundingBox: null,
    };
  }
}

async function downloadBufferFromUrl(imageUrl: string) {
  const headers = { ...DEFAULT_IMAGE_HEADERS } as Record<string, string>;

  try {
    const hostname = new URL(imageUrl).hostname.toLowerCase();
    if (hostname === "m.media-amazon.com") {
      headers.Referer = "https://www.amazon.com/";
    }
  } catch {
    // Ignore invalid URL parsing here and let fetch raise the real error below.
  }

  const response = await fetch(imageUrl, {
    cache: "no-store",
    headers,
  });
  if (!response.ok) {
    throw new Error(`Failed to download image: ${response.status} ${response.statusText}`);
  }

  const contentType = response.headers.get("content-type") || "image/png";
  const arrayBuffer = await response.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    contentType,
  };
}

async function cropFrontView(buffer: Uint8Array, region: FrontViewRegion | null) {
  if (!region) {
    return buffer;
  }

  const image = sharp(buffer);
  const metadata = await image.metadata();
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;

  if (!width || !height) {
    return buffer;
  }

  const left = clamp(Math.floor(region.x * width), 0, Math.max(width - 1, 0));
  const top = clamp(Math.floor(region.y * height), 0, Math.max(height - 1, 0));
  const cropWidth = clamp(Math.floor(region.w * width), 1, width - left);
  const cropHeight = clamp(Math.floor(region.h * height), 1, height - top);

  const cropped = await image
    .extract({
      left,
      top,
      width: cropWidth,
      height: cropHeight,
    })
    .png()
    .toBuffer();

  return new Uint8Array(cropped);
}

export async function cropBufferToNormalizedBbox(
  buffer: Uint8Array | Buffer,
  bbox: NormalizedBoundingBox,
) {
  const metadata = await sharp(buffer).metadata();
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;

  if (!width || !height) {
    return Buffer.from(buffer);
  }

  const padding = 0.04;
  const expandedX = clamp(bbox.x - padding, 0, 1);
  const expandedY = clamp(bbox.y - padding, 0, 1);
  const expandedW = clamp(bbox.w + padding * 2, 0.08, 1 - expandedX);
  const expandedH = clamp(bbox.h + padding * 2, 0.08, 1 - expandedY);
  const left = clamp(Math.floor(expandedX * width), 0, Math.max(width - 1, 0));
  const top = clamp(Math.floor(expandedY * height), 0, Math.max(height - 1, 0));
  const right = clamp(Math.ceil((expandedX + expandedW) * width), left + 1, width);
  const bottom = clamp(Math.ceil((expandedY + expandedH) * height), top + 1, height);
  const cropWidth = Math.max(right - left, 1);
  const cropHeight = Math.max(bottom - top, 1);
  const cropped = Buffer.from(
    await sharp(buffer)
      .extract({
        left,
        top,
        width: cropWidth,
        height: cropHeight,
      })
      .ensureAlpha()
      .png()
      .toBuffer(),
  );
  const { data, info } = await sharp(cropped)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let minX = info.width;
  let minY = info.height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const alpha = data[(y * info.width + x) * 4 + 3] ?? 0;
      if (alpha <= 8) {
        continue;
      }

      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }

  if (maxX < minX || maxY < minY) {
    return cropped;
  }

  return Buffer.from(
    await sharp(cropped)
      .extract({
        left: minX,
        top: minY,
        width: Math.max(maxX - minX + 1, 1),
        height: Math.max(maxY - minY + 1, 1),
      })
      .ensureAlpha()
      .png()
      .toBuffer(),
  );
}

async function classifyProductImage(imageUrl: string) {
  const response = await analyzeImage(
    imageUrl,
    CLASSIFICATION_SYSTEM_PROMPT,
    CLASSIFICATION_USER_PROMPT,
  );
  return parseClassification(response);
}

function buildPrepareValidationPrompt(category?: string | null) {
  return `
Analyze this product image. Answer in JSON only, no other text.

{
  "single_subject": true,
  "primary_item": "brief description of the main furniture item",
  "extra_objects": ["list of other objects if any"],
  "bounding_box": {
    "x": 0,
    "y": 0,
    "width": 1,
    "height": 1
  }
}

Rules:
- "single_subject" is true ONLY if there is exactly one piece of furniture and no other distinct objects.
- Focus on the primary ${category?.replaceAll("_", " ") ?? "furniture"} item.
- The bounding_box should tightly enclose the primary furniture item with about 5% padding on each side.
- Normalize all coordinates to 0-1 range relative to image dimensions.
`.trim();
}

async function analyzePeriphery(buffer: Buffer) {
  const { data, info } = await sharp(buffer)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const xBand = Math.max(Math.round(info.width * 0.15), 1);
  const yBand = Math.max(Math.round(info.height * 0.15), 1);
  let contentPixels = 0;

  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const isPeripheral =
        x < xBand
        || x >= info.width - xBand
        || y < yBand
        || y >= info.height - yBand;
      if (!isPeripheral) {
        continue;
      }

      const alpha = data[(y * info.width + x) * 4 + 3] ?? 0;
      if (alpha > 16) {
        contentPixels += 1;
      }
    }
  }

  return {
    width: info.width,
    height: info.height,
    peripheryContentRatio: contentPixels / Math.max(info.width * info.height, 1),
  };
}

async function peripheryCropFallback(buffer: Buffer) {
  const stats = await analyzePeriphery(buffer);
  if (stats.peripheryContentRatio <= 0.1) {
    return {
      buffer,
      cropApplied: false,
    };
  }

  const cropX = Math.round(stats.width * 0.15);
  const cropY = Math.round(stats.height * 0.15);
  const cropWidth = Math.max(Math.round(stats.width * 0.7), 1);
  const cropHeight = Math.max(Math.round(stats.height * 0.7), 1);
  const cropped = Buffer.from(
    await sharp(buffer)
      .extract({
        left: clamp(cropX, 0, Math.max(stats.width - 1, 0)),
        top: clamp(cropY, 0, Math.max(stats.height - 1, 0)),
        width: clamp(cropWidth, 1, stats.width - clamp(cropX, 0, Math.max(stats.width - 1, 0))),
        height: clamp(cropHeight, 1, stats.height - clamp(cropY, 0, Math.max(stats.height - 1, 0))),
      })
      .ensureAlpha()
      .png()
      .toBuffer(),
  );

  return {
    buffer: cropped,
    cropApplied: true,
  };
}

async function validateAndCropProductImage(
  extractedBuffer: Buffer,
  extractedImageUrl: string,
  category?: string | null,
) {
  const validationResult: PrepareValidation = {
    singleSubject: false,
    cropApplied: false,
    fallbackUsed: false,
    claudeVisionAvailable: true,
  };

  try {
    const response = await analyzeImage(
      extractedImageUrl,
      PREPARE_VALIDATION_SYSTEM_PROMPT,
      buildPrepareValidationPrompt(category),
    );
    const parsed = parsePrepareValidation(response);

    if (parsed.singleSubject) {
      validationResult.singleSubject = true;
      return {
        croppedBuffer: extractedBuffer,
        validationResult,
        boundingBox: parsed.boundingBox,
        fallbackReason: null,
      };
    }

    if (parsed.boundingBox) {
      const croppedBuffer = await cropBufferToNormalizedBbox(extractedBuffer, parsed.boundingBox);
      if (await validateExtraction(croppedBuffer, { maxCoverage: 1 })) {
        validationResult.cropApplied = true;
        if (!parsed.singleSubject && parsed.extraObjects.length > 0) {
          const refinedFallback = await peripheryCropFallback(croppedBuffer);
          if (
            refinedFallback.cropApplied
            && await validateExtraction(refinedFallback.buffer, { maxCoverage: 1 })
          ) {
            validationResult.fallbackUsed = true;
            return {
              croppedBuffer: refinedFallback.buffer,
              validationResult,
              boundingBox: {
                ...parsed.boundingBox,
                confidence: parsed.boundingBox.confidence ?? 0.8,
              },
              fallbackReason: "prepare_validation_fallback_used",
            };
          }
        }

        return {
          croppedBuffer,
          validationResult,
          boundingBox: {
            ...parsed.boundingBox,
            confidence: parsed.boundingBox.confidence ?? 0.8,
          },
          fallbackReason: null,
        };
      }
    }

    validationResult.fallbackUsed = true;
    const fallback = await peripheryCropFallback(extractedBuffer);
    validationResult.cropApplied = fallback.cropApplied;
    return {
      croppedBuffer: fallback.buffer,
      validationResult,
      boundingBox: parsed.boundingBox,
      fallbackReason: "prepare_validation_fallback_used",
    };
  } catch (error) {
    console.warn("[productImagePreprocessor] prepare validation fallback", {
      imageUrl: extractedImageUrl,
      category: category ?? null,
      error: error instanceof Error ? error.message : String(error),
    });
    validationResult.claudeVisionAvailable = false;
    validationResult.fallbackUsed = true;
    const fallback = await peripheryCropFallback(extractedBuffer);
    validationResult.cropApplied = fallback.cropApplied;
    return {
      croppedBuffer: fallback.buffer,
      validationResult,
      boundingBox: null,
      fallbackReason: "prepare_validation_fallback_used",
    };
  }
}

async function runExtractionModel(
  models: ModelConfig[],
  imageUrl: string,
  prompt?: string,
) {
  const errors: string[] = [];

  for (const [index, modelConfig] of models.entries()) {
    try {
      const output = await runPredictionWithRetry(
        modelConfig.model,
        modelConfig.buildInput(imageUrl, prompt),
        {
          timeout: 120000,
          maxRetries: 1,
        },
      );
      return await downloadModelOutput(output);
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown model error";
      console.error("[productImagePreprocessor] extraction model failed", {
        model: modelConfig.model,
        imageUrl,
        prompt: prompt ?? null,
        error: message,
      });
      errors.push(`${modelConfig.model}: ${message}`);

      if (index < models.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }

  throw new Error(`All extraction models failed: ${errors.join(" | ")}`);
}

async function validateExtraction(
  buffer: Buffer,
  thresholds: {
    minCoverage?: number;
    maxCoverage?: number;
  } = {},
) {
  const { data, info } = await sharp(buffer)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const totalPixels = info.width * info.height;
  if (!totalPixels) {
    return false;
  }

  let opaquePixels = 0;
  for (let index = 3; index < data.length; index += 4) {
    if ((data[index] ?? 0) > 16) {
      opaquePixels += 1;
    }
  }

  const coverage = opaquePixels / totalPixels;
  return (
    coverage >= (thresholds.minCoverage ?? 0.1)
    && coverage <= (thresholds.maxCoverage ?? 0.9)
  );
}

function getTargetModels(classification: ProductImageClassification) {
  if (classification === "scene") {
    return SCENE_SEGMENTATION_MODELS;
  }

  return BACKGROUND_REMOVAL_MODELS;
}

async function compareExistingExtractedHash(
  existingExtractedImageUrl: string | null | undefined,
  nextHash: string,
) {
  if (!existingExtractedImageUrl) {
    return false;
  }

  try {
    const existing = await downloadBufferFromUrl(existingExtractedImageUrl);
    const normalized = Buffer.from(
      await sharp(existing.buffer)
        .ensureAlpha()
        .png()
        .toBuffer(),
    );
    return computeBufferHash(normalized) !== nextHash;
  } catch (error) {
    console.warn("[productImagePreprocessor] failed to compare extracted image hash", {
      existingExtractedImageUrl,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

export async function preprocessProductImage(
  imageUrl: string,
  planId: string,
  options: PreprocessProductImageOptions = {},
): Promise<PreprocessResult> {
  const startedAt = Date.now();
  let classification: ProductImageClassification = "other";
  const defaultPrepareValidation: PrepareValidation = {
    singleSubject: false,
    cropApplied: false,
    fallbackUsed: false,
    claudeVisionAvailable: true,
  };

  try {
    const downloadedSource = await downloadBufferFromUrl(imageUrl);
    const normalizedSourceBuffer = Buffer.from(
      await sharp(downloadedSource.buffer)
        .ensureAlpha()
        .png()
        .toBuffer(),
    );
    const normalizedSourceUrl = await uploadToR2(
      normalizedSourceBuffer,
      `product-preprocess/${planId}/source-original-${Date.now()}.png`,
      "image/png",
    );

    const detected = await classifyProductImage(normalizedSourceUrl).catch((error) => {
      console.warn("[productImagePreprocessor] classification skipped", {
        planId,
        imageUrl,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        type: "other" as const,
        description: "",
        product_position: null,
        front_view_region: null,
      };
    });
    classification = detected.type;

    let sourceBuffer: Uint8Array = new Uint8Array(normalizedSourceBuffer);
    if (classification === "multi_angle") {
      sourceBuffer = await cropFrontView(sourceBuffer, detected.front_view_region);
    }

    const preparedSource = Buffer.from(
      await sharp(sourceBuffer)
        .ensureAlpha()
        .png()
        .toBuffer(),
    );
    const preparedSourceUrl =
      classification === "multi_angle"
        ? await uploadToR2(
            preparedSource,
            `product-preprocess/${planId}/source-${Date.now()}.png`,
            "image/png",
          )
        : normalizedSourceUrl;

    const extracted = await runExtractionModel(
      getTargetModels(classification),
      preparedSourceUrl,
      detected.description,
    );

    const rawExtractedBuffer = Buffer.from(
      await sharp(extracted.buffer)
        .ensureAlpha()
        .png()
        .toBuffer(),
    );

    const passesQualityCheck = await validateExtraction(rawExtractedBuffer);
    if (!passesQualityCheck) {
      return {
        success: false,
        extractedImageUrl: null,
        classification,
        needsManualCrop: true,
        processingTimeMs: Date.now() - startedAt,
        fallbackReason: null,
        mainSubjectBbox: null,
        extractedImageHash: null,
        cropApplied: false,
        invalidatesModel3dCache: false,
        prepareValidation: defaultPrepareValidation,
      };
    }

    const rawExtractedUrl = await uploadToR2(
      rawExtractedBuffer,
      `product-preprocess/${planId}/extracted-raw-${Date.now()}.png`,
      "image/png",
    );

    const validated = await validateAndCropProductImage(
      rawExtractedBuffer,
      rawExtractedUrl,
      options.category,
    );
    const finalBuffer = validated.croppedBuffer;
    const fallbackReason = validated.fallbackReason;
    const mainSubjectBbox = validated.boundingBox;
    const cropApplied = validated.validationResult.cropApplied;
    const prepareValidation = validated.validationResult;

    const extractedImageHash = computeBufferHash(finalBuffer);
    const invalidatesModel3dCache = await compareExistingExtractedHash(
      options.existingExtractedImageUrl,
      extractedImageHash,
    );

    const extractedImageUrl = await uploadToR2(
      finalBuffer,
      `product-preprocess/${planId}/extracted-${Date.now()}.png`,
      "image/png",
    );

    return {
      success: true,
      extractedImageUrl,
      classification,
      needsManualCrop: false,
      processingTimeMs: Date.now() - startedAt,
      fallbackReason,
      mainSubjectBbox,
      extractedImageHash,
      cropApplied,
      invalidatesModel3dCache,
      prepareValidation,
    };
  } catch (error) {
    console.error("[productImagePreprocessor] failed", {
      imageUrl,
      planId,
      category: options.category ?? null,
      classification,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    return {
      success: false,
      extractedImageUrl: null,
      classification,
      needsManualCrop: false,
      processingTimeMs: Date.now() - startedAt,
      fallbackReason: null,
      mainSubjectBbox: null,
      extractedImageHash: null,
      cropApplied: false,
      invalidatesModel3dCache: false,
      prepareValidation: defaultPrepareValidation,
    };
  }
}
