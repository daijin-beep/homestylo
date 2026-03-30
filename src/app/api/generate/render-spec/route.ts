import { NextResponse } from "next/server";
import type { EffectGenerationParams } from "@/lib/generation/effectProgress";
import { getOwnedEffectImageRecord } from "@/lib/generation/effectImageOwnership";
import { requireCurrentAppUser } from "@/lib/plan/userProfile";

interface EffectImageWithParams {
  id: string;
  generation_params: EffectGenerationParams | null;
  generation_status: string;
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const effectImageId = url.searchParams.get("effect_image_id")?.trim();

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

    if (!effectImage) {
      return NextResponse.json(
        { success: false, error: "Effect image not found." },
        { status: 404 },
      );
    }

    const renderSpec = effectImage.generation_params?.render_spec ?? null;
    if (!renderSpec) {
      return NextResponse.json(
        { success: false, error: "Render spec is not ready yet." },
        { status: 409 },
      );
    }

    return NextResponse.json({
      success: true,
      renderSpec,
      status: effectImage.generation_status,
    });
  } catch (error) {
    if (error instanceof Error && error.message === "Authentication required.") {
      return NextResponse.json(
        { success: false, error: "Please sign in first." },
        { status: 401 },
      );
    }

    const message =
      error instanceof Error ? error.message : "Failed to read render spec.";
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
