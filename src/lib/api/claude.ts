import "server-only";

const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";

interface ClaudeImageContent {
  type: "image";
  source: {
    type: "url";
    url: string;
  };
}

interface ClaudeTextContent {
  type: "text";
  text: string;
}

type ClaudeMessageContent = ClaudeImageContent | ClaudeTextContent;

interface ClaudeResponse {
  content?: ClaudeTextContent[];
  error?: {
    message?: string;
  };
}

function getAnthropicApiKey() {
  const key = process.env.ANTHROPIC_API_KEY;

  if (!key) {
    throw new Error("Missing ANTHROPIC_API_KEY.");
  }

  return key;
}

async function runClaudeVisionRequest(
  content: ClaudeMessageContent[],
  systemPrompt: string,
  userPrompt: string,
) {
  const apiKey = getAnthropicApiKey();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);

  try {
    const response = await fetch(ANTHROPIC_API_URL, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        system: systemPrompt,
        max_tokens: 1024,
        messages: [
          {
            role: "user",
            content: [
              ...content,
              {
                type: "text",
                text: userPrompt,
              },
            ],
          },
        ],
      }),
      signal: controller.signal,
      cache: "no-store",
    });

    const payload = (await response.json()) as ClaudeResponse;

    if (!response.ok) {
      throw new Error(payload.error?.message ?? "Claude Vision request failed.");
    }

    const responseContent = payload.content ?? [];
    const combinedText = responseContent
      .filter((item) => item.type === "text")
      .map((item) => item.text)
      .join("\n")
      .trim();

    if (!combinedText) {
      throw new Error("Claude Vision returned empty text.");
    }

    return combinedText;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("Claude Vision request timed out after 30 seconds.");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function analyzeImage(
  imageUrl: string,
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  return runClaudeVisionRequest(
    [
      {
        type: "image",
        source: {
          type: "url",
          url: imageUrl,
        },
      },
    ],
    systemPrompt,
    userPrompt,
  );
}

export async function analyzeImages(
  imageUrls: string[],
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  return runClaudeVisionRequest(
    imageUrls.map((imageUrl) => ({
      type: "image",
      source: {
        type: "url",
        url: imageUrl,
      },
    })),
    systemPrompt,
    userPrompt,
  );
}
