import "server-only";

import sharp from "sharp";
import { analyzeImages } from "@/lib/api/claude";
import { uploadToR2 } from "@/lib/api/r2";
import { generateWithFluxFillPro } from "@/lib/generation/fluxFillPro";
import { buildInpaintPrompt, describeProductImage } from "@/lib/generation/promptBuilder";
import {
  buildRefinementMask,
  compositeFurnitureOntoRoom,
  normalizePngBuffer,
} from "@/lib/generation/routeGArtifacts";
import {
  buildRouteGRenderSpec,
  resolveRouteGPlacement,
} from "@/lib/generation/routeGRenderSpec";
import { generateModel3d } from "@/lib/generation/trellis3d";
import {
  EffectGenerationParams,
  updateEffectProgress,
} from "@/lib/generation/effectProgress";
import { eraseExistingFurniture, generateFurnitureMask } from "@/lib/generation/furnitureEraser";
import { isLibcomConfigured, refineWithLibcom } from "@/lib/generation/libcomClient";
import { preprocessProductImage } from "@/lib/generation/productImagePreprocessor";
import { runAutoCalibration } from "@/lib/spatial/autoCalibrationPipeline";
import { rebuildCalibration } from "@/lib/spatial/cameraCalibrator";
import {
  getDefaultPositionForCategory,
  projectFurnitureMask,
} from "@/lib/spatial/furnitureProjector";
import { createServiceRoleClient } from "@/lib/supabase/admin";
import type {
  CameraCalibrationData,
  EffectValidation,
  EffectArtifactUrls,
  ExistingFurniture,
  FurnitureBBox3D,
  PlacementMode,
  SpatialAnalysis,
  Vec3mm,
} from "@/lib/types";

interface PlanRow {
  id: string;
  room_id: string;
  name: string;
  style_preference: string | null;
}

interface RoomRow {
  id: string;
  name: string;
  room_type: string;
  current_photo_url: string | null;
  original_photo_url: string | null;
  spatial_analysis: SpatialAnalysis | null;
  camera_calibration: CameraCalibrationData | null;
  calibration_accuracy: number | null;
  depth_map_url: string | null;
}

interface ProductAssetRow {
  name: string | null;
  image_url: string | null;
}

interface PlanItemRow {
  id: string;
  category: string;
  custom_name: string | null;
  custom_image_url: string | null;
  custom_width_mm: number | null;
  custom_depth_mm: number | null;
  custom_height_mm: number | null;
  status: string;
  sort_order: number;
  position_3d: Vec3mm | null;
  position_pixel: { x: number; y: number; width: number; height: number } | null;
  rotation_y: number | null;
  extracted_image_url: string | null;
  product_description: Record<string, unknown> | null;
  products: ProductAssetRow | null;
  model_3d_url: string | null;
  model_3d_source: string | null;
  model_3d_generated_at: string | null;
  placement_mode: PlacementMode | null;
  replace_target_id: string | null;
}

interface EffectImageRow {
  id: string;
  plan_id: string | null;
  generation_params: EffectGenerationParams | null;
}

interface EffectValidationResponse {
  furniture_visible: boolean;
  position_natural: boolean;
  has_major_artifacts: boolean;
  issues: string[];
  confidence: number | null;
}

const EFFECT_VALIDATION_SYSTEM_PROMPT =
  "You are a lenient quality checker for AI furniture visualization. Return only valid JSON.";
const ROUTE_G_REFINEMENT_DILATION_PX = 15;

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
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

function resolveItemName(item: PlanItemRow) {
  return item.custom_name ?? item.products?.name ?? item.category.replaceAll("_", " ");
}

function resolveItemImageUrl(item: PlanItemRow) {
  return item.custom_image_url ?? item.products?.image_url ?? null;
}

function resolveItemDimensions(item: PlanItemRow) {
  const width = item.custom_width_mm;
  const depth = item.custom_depth_mm;
  const height = item.custom_height_mm;

  if (!width || !depth || !height) {
    throw new Error(`${resolveItemName(item)} is missing required dimensions.`);
  }

  return { width, depth, height };
}

function readStoredProductDescription(item: PlanItemRow) {
  if (!item.product_description || typeof item.product_description !== "object") {
    return null;
  }

  const text = (item.product_description as Record<string, unknown>).text;
  return typeof text === "string" && text.trim() ? text.trim() : null;
}

function buildRoomDescription(room: RoomRow) {
  return [
    room.room_type.replaceAll("_", " "),
    room.spatial_analysis?.wall_color ? `${room.spatial_analysis.wall_color} walls` : null,
    room.spatial_analysis?.floor_material
      ? `${room.spatial_analysis.floor_material} flooring`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
}

function buildEffectValidationPrompt(
  furnitureDescription: string,
  expectedPosition: { centerX: number; centerY: number },
) {
  return `
You are a quality checker for an AI furniture visualization system.

IMAGE 1 is the generated effect image (room with AI-placed furniture).
IMAGE 2 is the original room photo (without furniture).

The system attempted to place ${furnitureDescription} near normalized position x=${expectedPosition.centerX.toFixed(2)}, y=${expectedPosition.centerY.toFixed(2)}.

Evaluate the effect image and answer in JSON only:
{
  "furniture_visible": true,
  "position_natural": true,
  "has_major_artifacts": false,
  "issues": ["list of specific problems if any"],
  "confidence": 0.0
}

Evaluation criteria:
- "furniture_visible": Is the described furniture item clearly visible in the image?
- "position_natural": Does the furniture look like it is sitting on the floor in a physically plausible location?
- "has_major_artifacts": Are there obvious visual glitches like duplicated furniture, severe seams, broken geometry, or ghosting?
- Be lenient. Only flag clear failures that a normal person would immediately notice.
`.trim();
}

function parseEffectValidationResponse(raw: string): EffectValidationResponse {
  try {
    const parsed = JSON.parse(extractJson(raw)) as Record<string, unknown>;
    return {
      furniture_visible: parsed.furniture_visible === true,
      position_natural: parsed.position_natural === true,
      has_major_artifacts: parsed.has_major_artifacts === true,
      issues: Array.isArray(parsed.issues)
        ? parsed.issues
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean)
        : [],
      confidence:
        typeof parsed.confidence === "number"
          ? clamp(parsed.confidence, 0, 1)
          : null,
    };
  } catch {
    return {
      furniture_visible: false,
      position_natural: false,
      has_major_artifacts: false,
      issues: [],
      confidence: null,
    };
  }
}

function scoreEffectValidation(result: EffectValidation) {
  return (
    (result.furniturePresent ? 1 : 0)
    + (result.positionPlausible ? 1 : 0)
    + (result.noMajorArtifacts ? 1 : 0)
    + (result.confidence ?? 0)
    + (result.overallPass ? 2 : 0)
  );
}

async function getImageSize(imageUrl: string) {
  const response = await fetch(imageUrl, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Failed to load room image: ${response.status} ${response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const metadata = await sharp(Buffer.from(arrayBuffer)).metadata();

  return {
    width: metadata.width ?? 1024,
    height: metadata.height ?? 768,
  };
}

async function downloadBuffer(imageUrl: string) {
  const response = await fetch(imageUrl, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Failed to download image: ${response.status} ${response.statusText}`);
  }

  return Buffer.from(await response.arrayBuffer());
}

async function readDepthMapBuffer(depthMapUrl: string) {
  const response = await fetch(depthMapUrl, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Failed to load depth map: ${response.status} ${response.statusText}`);
  }

  const { data, info } = await sharp(Buffer.from(await response.arrayBuffer()))
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  return {
    buffer: Buffer.from(data),
    width: info.width,
    height: info.height,
  };
}

async function computeExpectedPlacement(maskBuffer: Buffer) {
  const { data, info } = await sharp(maskBuffer)
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let minX = info.width;
  let minY = info.height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const value = data[y * info.width + x] ?? 0;
      if (value <= 128) {
        continue;
      }

      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }

  if (maxX < minX || maxY < minY) {
    return {
      centerX: 0.5,
      centerY: 0.7,
    };
  }

  return {
    centerX: ((minX + maxX) / 2) / Math.max(info.width, 1),
    centerY: ((minY + maxY) / 2) / Math.max(info.height, 1),
  };
}

async function validateEffectImage(input: {
  effectImageUrl: string;
  roomImageUrl: string;
  furnitureDescription: string;
  expectedPosition: {
    centerX: number;
    centerY: number;
  };
}) {
  const result: EffectValidation = {
    furniturePresent: false,
    positionPlausible: false,
    noMajorArtifacts: false,
    overallPass: false,
    retried: false,
    issues: [],
    confidence: null,
  };

  try {
    const response = await analyzeImages(
      [input.effectImageUrl, input.roomImageUrl],
      EFFECT_VALIDATION_SYSTEM_PROMPT,
      buildEffectValidationPrompt(input.furnitureDescription, input.expectedPosition),
    );
    const parsed = parseEffectValidationResponse(response);
    result.furniturePresent = parsed.furniture_visible;
    result.positionPlausible = parsed.position_natural;
    result.noMajorArtifacts = !parsed.has_major_artifacts;
    result.issues = parsed.issues;
    result.confidence = parsed.confidence;
    result.overallPass =
      result.furniturePresent && result.positionPlausible && result.noMajorArtifacts;

    return {
      passed: result.overallPass,
      issues: result.issues ?? [],
      validationResult: result,
    };
  } catch (error) {
    console.warn("[RouteG] Effect validation skipped: Claude Vision unavailable", {
      error: error instanceof Error ? error.message : String(error),
    });
    result.overallPass = true;
    result.issues = ["validation_skipped"];
    return {
      passed: true,
      issues: result.issues,
      validationResult: result,
    };
  }
}

async function loadRouteGContext(planId: string) {
  const supabase = createServiceRoleClient();

  const { data: plan, error: planError } = await supabase
    .from("furnishing_plans")
    .select("id, room_id, name, style_preference")
    .eq("id", planId)
    .single<PlanRow>();

  if (planError || !plan) {
    throw new Error("Furnishing plan not found.");
  }

  const { data: room, error: roomError } = await supabase
    .from("rooms")
    .select(
      "id, name, room_type, current_photo_url, original_photo_url, spatial_analysis, camera_calibration, calibration_accuracy, depth_map_url",
    )
    .eq("id", plan.room_id)
    .single<RoomRow>();

  if (roomError || !room) {
    throw new Error("Room not found for this furnishing plan.");
  }

  const { data: items, error: itemsError } = await supabase
    .from("furnishing_plan_items")
    .select(
      "id, category, custom_name, custom_image_url, custom_width_mm, custom_depth_mm, custom_height_mm, status, sort_order, position_3d, position_pixel, rotation_y, extracted_image_url, product_description, products(name, image_url), model_3d_url, model_3d_source, model_3d_generated_at, placement_mode, replace_target_id",
    )
    .eq("plan_id", planId)
    .neq("status", "abandoned")
    .order("sort_order", { ascending: true })
    .returns<PlanItemRow[]>();

  if (itemsError) {
    throw new Error(itemsError.message);
  }

  const activeItems = items ?? [];
  if (activeItems.length === 0) {
    throw new Error("Current plan has no renderable item.");
  }

  if (activeItems.length > 1) {
    throw new Error("Phase 1 Route G only supports one active item.");
  }

  const item = activeItems[0];
  const roomImageUrl = room.current_photo_url ?? room.original_photo_url;

  if (!roomImageUrl) {
    throw new Error("Room photo is missing.");
  }

  return {
    supabase,
    plan,
    room,
    item,
    roomImageUrl,
  };
}

async function ensureStrictCalibration(room: RoomRow, roomImageUrl: string) {
  const accuracy =
    room.calibration_accuracy ?? room.camera_calibration?.estimatedAccuracy ?? 0;

  if (room.camera_calibration && accuracy >= 0.1) {
    return rebuildCalibration(room.camera_calibration);
  }

  await runAutoCalibration(room.id, roomImageUrl).catch(() => undefined);

  const supabase = createServiceRoleClient();
  const { data: refreshedRoom } = await supabase
    .from("rooms")
    .select("camera_calibration, calibration_accuracy, depth_map_url")
    .eq("id", room.id)
    .maybeSingle<{
      camera_calibration: CameraCalibrationData | null;
      calibration_accuracy: number | null;
      depth_map_url: string | null;
    }>();

  const refreshedAccuracy =
    refreshedRoom?.calibration_accuracy
    ?? refreshedRoom?.camera_calibration?.estimatedAccuracy
    ?? 0;

  if (refreshedRoom?.camera_calibration && refreshedAccuracy >= 0.1) {
    return {
      calibration: rebuildCalibration(refreshedRoom.camera_calibration),
      depthMapUrl: refreshedRoom.depth_map_url,
      accuracy: refreshedAccuracy,
    };
  }

  throw new Error("Route G requires successful DepthPro calibration with accuracy >= 0.1.");
}

function buildSelectedExistingFurnitureMask(
  replaceTarget: ExistingFurniture | null,
  imageWidth: number,
  imageHeight: number,
) {
  if (!replaceTarget) {
    return Promise.resolve<Buffer | null>(null);
  }

  return generateFurnitureMask({
    existingFurniture: [replaceTarget],
    imageWidth,
    imageHeight,
    roomWidthMm: Math.max(replaceTarget.estimated_width_mm * 2.6, 2400),
    roomDepthMm: Math.max(replaceTarget.estimated_depth_mm * 4, 2400),
    featherPx: 18,
    maskMode: "replace",
  });
}

async function logEraseMaskDiagnostics(existingFurnitureMask: Buffer | null) {
  if (!existingFurnitureMask) {
    console.log("[RouteG] Erase mask coverage: 0.0% (no replace mask)");
    return;
  }

  const maskMeta = await sharp(existingFurnitureMask).metadata();
  console.log("[RouteG] Erase mask size:", maskMeta.width, "x", maskMeta.height);

  const { data, info } = await sharp(existingFurnitureMask)
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let whitePixels = 0;

  for (const value of data) {
    if (value > 128) {
      whitePixels += 1;
    }
  }

  const coverage = whitePixels / Math.max(info.width * info.height, 1);
  console.log("[RouteG] Erase mask coverage:", `${(coverage * 100).toFixed(1)}%`);
}

function getPlacementMode(item: PlanItemRow) {
  return item.placement_mode === "replace" ? "replace" : "add";
}

function resolveRouteGRotationY(item: PlanItemRow, replaceTarget: ExistingFurniture | null) {
  const hasSofaTarget =
    item.category === "sofa" || replaceTarget?.category?.toLowerCase().includes("sofa") === true;

  if (hasSofaTarget && (item.rotation_y == null || item.rotation_y === 0)) {
    return 180;
  }

  return item.rotation_y ?? 0;
}

export async function runRouteGPipeline(effectImageId: string, planId: string): Promise<void> {
  const startedAt = Date.now();

  try {
    const { supabase, room, item, roomImageUrl } = await loadRouteGContext(planId);
    const itemName = resolveItemName(item);
    const itemImageUrl = resolveItemImageUrl(item);

    if (!itemImageUrl) {
      throw new Error(`${itemName} is missing a source image.`);
    }

    await updateEffectProgress(effectImageId, {
      generationStatus: "analyzing",
      progress: {
        stage: "analyzing",
        message: "Analyzing room calibration for Route G...",
        currentItem: itemName,
        currentIndex: 1,
        totalItems: 1,
      },
      extraParams: {
        pipeline: "route_g",
        pipeline_mode: "route_g",
        started_at: new Date().toISOString(),
      },
    });

    const imageSize = await getImageSize(roomImageUrl);
    const calibrationResult = await ensureStrictCalibration(room, roomImageUrl);
    const calibration = "calibration" in calibrationResult
      ? calibrationResult.calibration
      : calibrationResult;
    const calibrationAccuracy = "accuracy" in calibrationResult
      ? calibrationResult.accuracy
      : calibration.estimatedAccuracy;
    const depthMapUrl =
      "depthMapUrl" in calibrationResult ? calibrationResult.depthMapUrl : room.depth_map_url;

    await updateEffectProgress(effectImageId, {
      generationStatus: "reconstructing",
      progress: {
        stage: "reconstructing",
        message: "Preparing product cutout and 3D model...",
        currentItem: itemName,
        currentIndex: 1,
        totalItems: 1,
      },
      extraParams: {
        calibration_accuracy: calibrationAccuracy,
      },
    });

    const preprocessResult = await preprocessProductImage(itemImageUrl, planId, {
      category: item.category,
      existingExtractedImageUrl: item.extracted_image_url,
    });
    console.log("[RouteG] Prepare validation:", JSON.stringify(preprocessResult.prepareValidation));
    const extractedImageUrl = preprocessResult.extractedImageUrl ?? item.extracted_image_url;
    if (!extractedImageUrl) {
      throw new Error(`${itemName} failed during product preprocessing.`);
    }

    let model3dUrl = preprocessResult.invalidatesModel3dCache ? null : item.model_3d_url;
    let model3dSource = preprocessResult.invalidatesModel3dCache ? null : item.model_3d_source;
    let model3dGeneratedAt = preprocessResult.invalidatesModel3dCache
      ? null
      : item.model_3d_generated_at;

    if (!model3dUrl) {
      const generatedModel = await generateModel3d({
        imageUrl: extractedImageUrl,
        planId,
      });
      model3dUrl = generatedModel.model3dUrl;
      model3dSource = generatedModel.source;
      model3dGeneratedAt = new Date().toISOString();
    }

    if (!model3dUrl) {
      throw new Error(`${itemName} failed to generate a 3D model.`);
    }

    const productDescription =
      readStoredProductDescription(item)
      ?? (await describeProductImage(extractedImageUrl, itemName, item.category));

    const dimensions = resolveItemDimensions(item);
    const placementMode = getPlacementMode(item);
    const depthMap =
      depthMapUrl && (placementMode === "replace" || room.depth_map_url)
        ? await readDepthMapBuffer(depthMapUrl)
        : null;

    // No hard crash for missing depth map - use estimated fallback position instead

    const placement = resolveRouteGPlacement({
      placementMode,
      replaceTargetId: item.replace_target_id,
      existingFurniture: room.spatial_analysis?.existing_furniture ?? [],
      imageWidth: imageSize.width,
      imageHeight: imageSize.height,
      fallbackPosition: item.position_3d ?? getDefaultPositionForCategory(item.category),
      calibration,
      depthMap,
      itemDimensionsMm: dimensions,
    });
    console.log("[RouteG] Replace target:", JSON.stringify(placement.replaceTarget));

    const furnitureBBox: FurnitureBBox3D = {
      center: placement.position,
      width: dimensions.width,
      depth: dimensions.depth,
      height: dimensions.height,
      rotationY: resolveRouteGRotationY(item, placement.replaceTarget),
    };

    const projection = await projectFurnitureMask(
      calibration,
      furnitureBBox,
      imageSize.width,
      imageSize.height,
    );

    const existingFurnitureMask = await buildSelectedExistingFurnitureMask(
      placement.replaceTarget,
      imageSize.width,
      imageSize.height,
    );
    await logEraseMaskDiagnostics(existingFurnitureMask);
    const erasedRoom =
      placement.placementMode === "replace"
        ? await eraseExistingFurniture(roomImageUrl, existingFurnitureMask, planId)
        : {
            cleanRoomUrl: roomImageUrl,
            eraseMaskUrl: null,
            processingTimeMs: 0,
          };

    const renderImageSize =
      placement.placementMode === "replace"
        ? await getImageSize(erasedRoom.cleanRoomUrl)
        : imageSize;

    const renderSpec = buildRouteGRenderSpec({
      effectImageId,
      planId,
      itemId: item.id,
      itemName,
      category: item.category,
      roomImageUrl: erasedRoom.cleanRoomUrl,
      roomImageWidth: renderImageSize.width,
      roomImageHeight: renderImageSize.height,
      model3dUrl,
      placementMode: placement.placementMode,
      replaceTargetId: placement.replaceTarget?.id ?? null,
      calibration,
      furnitureBBox,
      lightingDirection: room.spatial_analysis?.lighting_direction,
    });

    const { error: itemUpdateError } = await supabase
      .from("furnishing_plan_items")
      .update({
        position_3d: furnitureBBox.center,
        position_pixel: projection.boundingRect,
        rotation_y: furnitureBBox.rotationY,
        extracted_image_url: extractedImageUrl,
        candidate_image_urls: [itemImageUrl, extractedImageUrl],
        product_description: {
          text: productDescription,
          source: "claude_vision",
          generated_at: new Date().toISOString(),
          reference_image_url: extractedImageUrl,
        },
        model_3d_url: model3dUrl,
        model_3d_source: model3dSource,
        model_3d_generated_at: model3dGeneratedAt,
        placement_mode: placement.placementMode,
        replace_target_id: placement.replaceTarget?.id ?? null,
      })
      .eq("id", item.id);

    if (itemUpdateError) {
      throw new Error(itemUpdateError.message);
    }

    const artifactUrls: EffectArtifactUrls = {
      roomBaseUrl: roomImageUrl,
      cleanRoomUrl: erasedRoom.cleanRoomUrl,
      eraseMaskUrl: erasedRoom.eraseMaskUrl,
    };

    await updateEffectProgress(effectImageId, {
      generationStatus: "awaiting_client_render",
      progress: {
        stage: "awaiting_client_render",
        message: "Waiting for the browser renderer to produce RGBA artifacts...",
        currentItem: itemName,
        currentIndex: 1,
        totalItems: 1,
      },
      extraParams: {
        calibration_accuracy: calibrationAccuracy,
        client_render_required: true,
        render_spec: renderSpec,
        artifact_urls: artifactUrls,
        productDescription: productDescription,
        preprocess_fallback_reason: preprocessResult.fallbackReason,
        main_subject_bbox: preprocessResult.mainSubjectBbox,
        prepareValidation: preprocessResult.prepareValidation,
        processingTimeMs: Date.now() - startedAt,
      },
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Route G rendering pipeline failed.";

    await updateEffectProgress(effectImageId, {
      generationStatus: "failed",
      errorMessage: message,
      extraParams: {
        failed_at: new Date().toISOString(),
        processingTimeMs: Date.now() - startedAt,
      },
    });
  }
}

async function getEffectImageContext(effectImageId: string) {
  const supabase = createServiceRoleClient();
  const { data: effectImage, error } = await supabase
    .from("effect_images")
    .select("id, plan_id, generation_params")
    .eq("id", effectImageId)
    .single<EffectImageRow>();

  if (error || !effectImage?.plan_id) {
    throw new Error("Effect image not found for Route G artifact processing.");
  }

  return {
    effectImage,
    ...(await loadRouteGContext(effectImage.plan_id)),
  };
}

export async function finalizeRouteGArtifacts(effectImageId: string): Promise<void> {
  const startedAt = Date.now();

  try {
    const { effectImage, plan, room, roomImageUrl } = await getEffectImageContext(effectImageId);
    const generationParams = effectImage.generation_params ?? {};
    const artifactUrls = generationParams.artifact_urls ?? {};
    const baseRoomUrl = artifactUrls.cleanRoomUrl ?? artifactUrls.roomBaseUrl ?? roomImageUrl;
    const furnitureRgbaUrl = artifactUrls.furnitureRgbaUrl ?? null;
    const furnitureMaskUrl = artifactUrls.furnitureMaskUrl ?? null;

    if (!baseRoomUrl || !furnitureRgbaUrl || !furnitureMaskUrl) {
      throw new Error("Route G artifact upload is incomplete.");
    }

    const roomBuffer = await downloadBuffer(baseRoomUrl);
    const furnitureRgbaBuffer = await normalizePngBuffer(await downloadBuffer(furnitureRgbaUrl));
    const furnitureMaskBuffer = await normalizePngBuffer(await downloadBuffer(furnitureMaskUrl));

    await updateEffectProgress(effectImageId, {
      generationStatus: "compositing",
      progress: {
        stage: "compositing",
        message: "Compositing Route G render into the room photo...",
        currentIndex: 1,
        totalItems: 1,
      },
      extraParams: {
        client_render_required: false,
      },
    });

    const compositeBuffer = await compositeFurnitureOntoRoom(roomBuffer, furnitureRgbaBuffer);
    const compositeUrl = await uploadToR2(
      compositeBuffer,
      `route-g/${plan.id}/composite-${Date.now()}.png`,
      "image/png",
    );

    await updateEffectProgress(effectImageId, {
      generationStatus: "refining",
      progress: {
        stage: "refining",
        message: "Refining lighting, edges, and contact shadows...",
        currentIndex: 1,
        totalItems: 1,
        previewUrl: compositeUrl,
      },
      extraParams: {
        roughPreviewUrl: compositeUrl,
        artifact_urls: {
          compositeUrl,
        },
      },
    });

    const refinementMask = await buildRefinementMask(furnitureMaskBuffer, {
      refinementDilationPx: ROUTE_G_REFINEMENT_DILATION_PX,
    });
    console.log(
      `[RouteG] Mask dilation: tight=${(refinementMask.stats.tightCoverageRatio * 100).toFixed(1)}%, dilated=${(refinementMask.stats.dilatedCoverageRatio * 100).toFixed(1)}% (+${(refinementMask.stats.coverageDeltaRatio * 100).toFixed(1)}%), dilationPx=${refinementMask.stats.refinementDilationPx}`,
    );
    const refinementMaskBuffer = refinementMask.maskBuffer;
    const refinementMaskUrl = await uploadToR2(
      refinementMaskBuffer,
      `route-g/${plan.id}/refine-mask-${Date.now()}.png`,
      "image/png",
    );

    const roomDescription = buildRoomDescription(room);
    const lightingDirection = room.spatial_analysis?.lighting_direction ?? "soft interior lighting";
    const refinementPrompt = buildInpaintPrompt(roomDescription, lightingDirection);
    const expectedPosition = await computeExpectedPlacement(furnitureMaskBuffer);
    const furnitureDescription =
      generationParams.productDescription
      ?? "the intended furniture item";

    let finalImageUrl: string;
    let refinementModel: string;
    let fallbackReason: string | null = null;
    let effectValidation: EffectValidation = {
      furniturePresent: false,
      positionPlausible: false,
      noMajorArtifacts: false,
      overallPass: true,
      retried: false,
      issues: ["validation_skipped"],
      confidence: null,
    };

    const runValidatedFluxAttempt = async () => {
      const initialSeed = Math.floor(Math.random() * 1_000_000_000);
      const firstAttempt = await generateWithFluxFillPro({
        imageUrl: compositeUrl,
        maskUrl: refinementMaskUrl,
        prompt: refinementPrompt,
        planId: plan.id,
        seed: initialSeed,
      });
      const firstValidation = await validateEffectImage({
        effectImageUrl: firstAttempt.imageUrl,
        roomImageUrl: baseRoomUrl,
        furnitureDescription,
        expectedPosition,
      });

      let chosenAttempt = firstAttempt;
      let chosenValidation = firstValidation;
      let retried = false;

      if (!firstValidation.passed) {
        retried = true;
        console.log(
          `[RouteG] Effect validation failed: ${(firstValidation.issues ?? []).join(", ") || "unknown issues"}. Retrying with new seed.`,
        );

        const retryAttempt = await generateWithFluxFillPro({
          imageUrl: compositeUrl,
          maskUrl: refinementMaskUrl,
          prompt: refinementPrompt,
          planId: plan.id,
          seed: initialSeed + 1,
        });
        const retryValidation = await validateEffectImage({
          effectImageUrl: retryAttempt.imageUrl,
          roomImageUrl: baseRoomUrl,
          furnitureDescription,
          expectedPosition,
        });

        if (
          retryValidation.passed
          || scoreEffectValidation(retryValidation.validationResult)
            >= scoreEffectValidation(firstValidation.validationResult)
        ) {
          chosenAttempt = retryAttempt;
          chosenValidation = retryValidation;
        }

        if (!retryValidation.passed) {
          console.warn("[RouteG] Effect validation failed on retry. Proceeding with best attempt.");
        }
      }

      const normalizedValidation: EffectValidation = {
        ...chosenValidation.validationResult,
        retried,
        issues: chosenValidation.issues,
      };
      console.log("[RouteG] Effect validation:", JSON.stringify(normalizedValidation));

      return {
        imageUrl: chosenAttempt.imageUrl,
        model: chosenAttempt.model,
        validation: normalizedValidation,
      };
    };

    if (isLibcomConfigured()) {
      try {
        const result = await refineWithLibcom({
          compositeImageUrl: compositeUrl,
          furnitureMaskUrl,
          furnitureImageUrl: furnitureRgbaUrl,
          effectImageId,
          lightingDirection,
          roomDescription,
        });
        finalImageUrl = result.imageUrl;
        refinementModel = "libcom";
        const validation = await validateEffectImage({
          effectImageUrl: finalImageUrl,
          roomImageUrl: baseRoomUrl,
          furnitureDescription,
          expectedPosition,
        });
        effectValidation = {
          ...validation.validationResult,
          retried: false,
          issues: validation.issues,
        };
        console.log("[RouteG] Effect validation:", JSON.stringify(effectValidation));
      } catch (error) {
        fallbackReason =
          error instanceof Error ? error.message : "libcom refinement failed unexpectedly.";
        const fallbackResult = await runValidatedFluxAttempt();
        finalImageUrl = fallbackResult.imageUrl;
        refinementModel = fallbackResult.model;
        effectValidation = fallbackResult.validation;
      }
    } else {
      const fallbackResult = await runValidatedFluxAttempt();
      finalImageUrl = fallbackResult.imageUrl;
      refinementModel = fallbackResult.model;
      effectValidation = fallbackResult.validation;
    }

    await updateEffectProgress(effectImageId, {
      generationStatus: "done",
      imageUrl: finalImageUrl,
      progress: {
        stage: "done",
        message: "Route G rendering completed.",
        currentIndex: 1,
        totalItems: 1,
      },
      extraParams: {
        model: refinementModel,
        fallback_reason: fallbackReason,
        effectValidation,
        artifact_urls: {
          refinementMaskUrl,
          refinedUrl: finalImageUrl,
        },
        processingTimeMs: Date.now() - startedAt,
      },
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Route G artifact processing failed.";

    await updateEffectProgress(effectImageId, {
      generationStatus: "failed",
      errorMessage: message,
      extraParams: {
        failed_at: new Date().toISOString(),
        processingTimeMs: Date.now() - startedAt,
      },
    });
  }
}
