import "server-only";

import { createServiceRoleClient } from "@/lib/supabase/admin";
import {
  mergeEffectGenerationParams,
  type EffectGenerationParams,
} from "@/lib/generation/effectProgressState";

export {
  mergeEffectGenerationParams,
  type EffectGenerationParams,
  type EffectProgressStage,
} from "@/lib/generation/effectProgressState";

export async function updateEffectProgress(
  effectImageId: string,
  payload: {
    generationStatus: string;
    progress?: EffectGenerationParams["progress"];
    imageUrl?: string | null;
    extraParams?: Partial<EffectGenerationParams>;
    errorMessage?: string | null;
  },
) {
  const supabase = createServiceRoleClient();
  const { data: record } = await supabase
    .from("effect_images")
    .select("generation_params")
    .eq("id", effectImageId)
    .maybeSingle<{ generation_params: EffectGenerationParams | null }>();

  const nextParams = mergeEffectGenerationParams(record?.generation_params, {
    progress: payload.progress,
    extraParams: payload.extraParams,
  });

  const { error } = await supabase
    .from("effect_images")
    .update({
      generation_status: payload.generationStatus,
      image_url: payload.imageUrl ?? null,
      generation_params: nextParams,
      error_message: payload.errorMessage ?? null,
    })
    .eq("id", effectImageId);

  if (error) {
    throw new Error(error.message);
  }
}
