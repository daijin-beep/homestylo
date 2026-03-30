import { NextResponse } from "next/server";
import type { EffectGenerationParams, EffectProgressStage } from "@/lib/generation/effectProgress";
import { createServiceRoleClient } from "@/lib/supabase/admin";

interface EffectImageStatusRow {
  generation_status: string;
  image_url: string | null;
  error_message: string | null;
  version: number;
  generation_params: EffectGenerationParams | null;
}

function normalizeStage(value: string | undefined | null): EffectProgressStage | null {
  switch (value) {
    case "analyzing":
    case "reconstructing":
    case "preparing":
    case "awaiting_client_render":
    case "rendering":
    case "compositing":
    case "refining":
    case "generating":
    case "done":
      return value;
    default:
      return null;
  }
}

function mapStatusToStage(status: string): EffectProgressStage {
  switch (status) {
    case "reconstructing":
      return "reconstructing";
    case "preparing":
      return "preparing";
    case "awaiting_client_render":
      return "awaiting_client_render";
    case "rendering":
      return "rendering";
    case "compositing":
      return "compositing";
    case "refining":
      return "refining";
    case "generating":
      return "generating";
    case "done":
      return "done";
    default:
      return "analyzing";
  }
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const planId = url.searchParams.get("plan_id")?.trim();

    if (!planId) {
      return NextResponse.json(
        { success: false, error: "Missing plan_id." },
        { status: 400 },
      );
    }

    const supabase = createServiceRoleClient();
    const { data: record, error } = await supabase
      .from("effect_images")
      .select("generation_status, image_url, error_message, version, generation_params")
      .eq("plan_id", planId)
      .order("version", { ascending: false })
      .limit(1)
      .maybeSingle<EffectImageStatusRow>();

    if (error) {
      throw new Error(error.message);
    }

    if (!record) {
      return NextResponse.json({
        success: true,
        status: "pending",
        stage: "analyzing",
        imageUrl: null,
        previewUrl: null,
        currentItem: null,
        currentIndex: null,
        totalItems: null,
        errorMessage: null,
        version: 0,
        params: null,
        clientRenderRequired: false,
        pipelineMode: null,
      });
    }

    const progress = record.generation_params?.progress;
    const stage =
      normalizeStage(progress?.stage) ?? mapStatusToStage(record.generation_status);

    return NextResponse.json({
      success: true,
      status: record.generation_status,
      stage,
      imageUrl: record.image_url || null,
      previewUrl: progress?.previewUrl ?? record.generation_params?.roughPreviewUrl ?? null,
      currentItem: progress?.currentItem ?? null,
      currentIndex: progress?.currentIndex ?? null,
      totalItems: progress?.totalItems ?? null,
      errorMessage: record.error_message || null,
      version: record.version,
      params: record.generation_params,
      clientRenderRequired: record.generation_params?.client_render_required ?? false,
      pipelineMode: record.generation_params?.pipeline_mode ?? record.generation_params?.pipeline ?? null,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to read generation status.";
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
