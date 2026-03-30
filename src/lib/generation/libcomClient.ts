import "server-only";

interface LibcomRefinementRequest {
  compositeImageUrl: string;
  furnitureMaskUrl: string;
  furnitureImageUrl: string;
  effectImageId: string;
  lightingDirection?: string | null;
  roomDescription?: string | null;
}

interface LibcomRefinementResponse {
  image_url?: string;
  imageUrl?: string;
}

function getLibcomConfig() {
  const baseUrl = process.env.LIBCOM_API_URL?.trim() ?? "";
  const apiKey = process.env.LIBCOM_API_KEY?.trim() ?? "";

  return {
    enabled: Boolean(baseUrl),
    baseUrl,
    apiKey,
  };
}

export function isLibcomConfigured() {
  return getLibcomConfig().enabled;
}

export async function refineWithLibcom(
  payload: LibcomRefinementRequest,
): Promise<{ imageUrl: string }> {
  const config = getLibcomConfig();
  if (!config.enabled) {
    throw new Error("LIBCOM_API_URL is not configured.");
  }

  const response = await fetch(`${config.baseUrl.replace(/\/$/, "")}/harmonize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify(payload),
    cache: "no-store",
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`libcom refinement failed: ${response.status} ${body}`);
  }

  const json = (await response.json()) as LibcomRefinementResponse;
  const imageUrl = json.image_url ?? json.imageUrl ?? null;

  if (!imageUrl) {
    throw new Error("libcom refinement did not return an image url.");
  }

  return { imageUrl };
}
