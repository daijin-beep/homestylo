import type { SupabaseClient } from "@supabase/supabase-js";

interface EffectImageRecord {
  id: string;
  plan_id: string | null;
  generation_status: string;
  generation_params: Record<string, unknown> | null;
  image_url: string | null;
  error_message: string | null;
}

export async function getOwnedEffectImageRecord(
  supabase: SupabaseClient,
  userId: string,
  effectImageId: string,
) {
  const { data: effectImage, error: effectImageError } = await supabase
    .from("effect_images")
    .select("id, plan_id, generation_status, generation_params, image_url, error_message")
    .eq("id", effectImageId)
    .maybeSingle<EffectImageRecord>();

  if (effectImageError || !effectImage || !effectImage.plan_id) {
    return null;
  }

  const { data: plan, error: planError } = await supabase
    .from("furnishing_plans")
    .select("id, room_id")
    .eq("id", effectImage.plan_id)
    .maybeSingle<{ id: string; room_id: string }>();

  if (planError || !plan) {
    return null;
  }

  const { data: room, error: roomError } = await supabase
    .from("rooms")
    .select("id, home_id")
    .eq("id", plan.room_id)
    .maybeSingle<{ id: string; home_id: string }>();

  if (roomError || !room) {
    return null;
  }

  const { data: home, error: homeError } = await supabase
    .from("homes")
    .select("id")
    .eq("id", room.home_id)
    .eq("user_id", userId)
    .maybeSingle<{ id: string }>();

  if (homeError || !home) {
    return null;
  }

  return effectImage;
}
