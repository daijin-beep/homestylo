import { after, NextResponse } from "next/server";
import { uploadToR2 } from "@/lib/api/r2";
import type { EffectGenerationParams } from "@/lib/generation/effectProgress";
import { getOwnedEffectImageRecord } from "@/lib/generation/effectImageOwnership";
import { updateEffectProgress } from "@/lib/generation/effectProgress";
import { finalizeRouteGArtifacts } from "@/lib/generation/routeGPipeline";
import { requireCurrentAppUser } from "@/lib/plan/userProfile";

interface EffectImageWithParams {
  id: string;
  plan_id: string | null;
  generation_params: EffectGenerationParams | null;
  generation_status: string;
}

function scheduleTask(task: () => Promise<void>) {
  if (typeof after === "function") {
    after(() => {
      void task();
    });
    return;
  }

  void task();
}

async function uploadArtifactFile(planId: string, prefix: string, file: File) {
  const buffer = Buffer.from(await file.arrayBuffer());
  const contentType = file.type || "image/png";
  return uploadToR2(
    buffer,
    `route-g/${planId}/${prefix}-${Date.now()}.png`,
    contentType,
  );
}

export async function POST(request: Request) {
  try {
    const formData = await request.formData();
    const effectImageId = String(formData.get("effect_image_id") ?? "").trim();
    const errorMessage = String(formData.get("error_message") ?? "").trim() || null;

    if (!effectImageId) {
      return NextResponse.json(
        { success: false, error: "Missing effect_image_id." },
        { status: 400 },
      );
    }

    const { authUser, adminSupabase } = await requireCurrentAppUser();
    const effectImage = (await getOwnedEffectImageRecord(
      adminSupabase,
      authUser.id,
      effectImageId,
    )) as EffectImageWithParams | null;

    if (!effectImage || !effectImage.plan_id) {
      return NextResponse.json(
        { success: false, error: "Effect image not found." },
        { status: 404 },
      );
    }

    if (errorMessage) {
      await updateEffectProgress(effectImageId, {
        generationStatus: "failed",
        errorMessage,
        extraParams: {
          client_render_required: false,
          failed_at: new Date().toISOString(),
        },
      });

      return NextResponse.json({ success: true }, { status: 200 });
    }

    const rgbaFile = formData.get("rgba");
    const maskFile = formData.get("mask");
    const depthFile = formData.get("depth");
    const orientationCheckRaw = String(formData.get("orientation_check") ?? "").trim();
    let orientationCheck: EffectGenerationParams["orientationCheck"] = null;

    if (orientationCheckRaw) {
      try {
        orientationCheck = JSON.parse(orientationCheckRaw) as EffectGenerationParams["orientationCheck"];
      } catch {
        orientationCheck = null;
      }
    }

    if (!(rgbaFile instanceof File) || !(maskFile instanceof File)) {
      return NextResponse.json(
        { success: false, error: "rgba and mask files are required." },
        { status: 400 },
      );
    }

    const rgbaUrl = await uploadArtifactFile(effectImage.plan_id, "furniture-rgba", rgbaFile);
    const maskUrl = await uploadArtifactFile(effectImage.plan_id, "furniture-mask", maskFile);
    const depthUrl =
      depthFile instanceof File
        ? await uploadArtifactFile(effectImage.plan_id, "furniture-depth", depthFile)
        : null;

    await updateEffectProgress(effectImageId, {
      generationStatus: "rendering",
      progress: {
        stage: "rendering",
        message: "Received browser render artifacts. Finalizing Route G...",
        currentIndex: 1,
        totalItems: 1,
        previewUrl: rgbaUrl,
      },
      extraParams: {
        client_render_required: false,
        roughPreviewUrl: rgbaUrl,
        orientationCheck,
        artifact_urls: {
          furnitureRgbaUrl: rgbaUrl,
          furnitureMaskUrl: maskUrl,
          furnitureDepthUrl: depthUrl,
        },
      },
    });

    scheduleTask(() => finalizeRouteGArtifacts(effectImageId));

    return NextResponse.json({ success: true }, { status: 202 });
  } catch (error) {
    if (error instanceof Error && error.message === "Authentication required.") {
      return NextResponse.json(
        { success: false, error: "Please sign in first." },
        { status: 401 },
      );
    }

    const message =
      error instanceof Error ? error.message : "Failed to upload render artifacts.";
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
