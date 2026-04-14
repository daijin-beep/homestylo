"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  ProgressiveLoading,
  type ProgressiveStage,
} from "@/components/generate/ProgressiveLoading";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { renderRouteGArtifacts } from "@/lib/generation/routeGClientRenderer";
import type { RouteGRenderSpec } from "@/lib/types";

interface GeneratePageClientProps {
  planId: string;
}

interface StatusPayload {
  success?: boolean;
  status?: string;
  stage?: ProgressiveStage;
  imageUrl?: string | null;
  previewUrl?: string | null;
  currentItem?: string | null;
  currentIndex?: number | null;
  totalItems?: number | null;
  errorMessage?: string | null;
  effectImageId?: string | null;
  clientRenderRequired?: boolean;
  pipelineMode?: string | null;
  params?: {
    render_spec?: RouteGRenderSpec | null;
  } | null;
}

interface StartGenerationPayload {
  success?: boolean;
  error?: string;
  reason?: string;
  effectImageId?: string;
  pipelineMode?: string;
  fallbackReason?: string | null;
}

export default function GeneratePageClient({ planId }: GeneratePageClientProps) {
  const searchParams = useSearchParams();
  const requestedPipelineMode = searchParams.get("pipeline_mode")?.trim() ?? null;
  const [stage, setStage] = useState<ProgressiveStage>("analyzing");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [finalImageUrl, setFinalImageUrl] = useState<string | null>(null);
  const [currentItem, setCurrentItem] = useState<string | undefined>(undefined);
  const [currentIndex, setCurrentIndex] = useState<number | undefined>(undefined);
  const [totalItems, setTotalItems] = useState<number | undefined>(undefined);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isBootstrapping, setIsBootstrapping] = useState(true);
  const [pipelineMode, setPipelineMode] = useState<string | null>(null);
  const startedRef = useRef(false);
  const effectImageIdRef = useRef<string | null>(null);
  const renderAttemptedRef = useRef<string | null>(null);
  const renderInFlightRef = useRef(false);

  useEffect(() => {
    if (!planId || startedRef.current) {
      return;
    }

    startedRef.current = true;
    let active = true;
    let timer: number | null = null;

    async function uploadRenderFailure(effectId: string, message: string) {
      try {
        const formData = new FormData();
        formData.set("effect_image_id", effectId);
        formData.set("error_message", message);
        await fetch("/api/generate/render-artifacts", {
          method: "POST",
          body: formData,
        });
      } catch {
        // Ignore best-effort failure propagation.
      }
    }

    async function triggerRouteGRender(nextEffectImageId: string) {
      if (renderInFlightRef.current || renderAttemptedRef.current === nextEffectImageId) {
        return;
      }

      renderInFlightRef.current = true;

      try {
        const renderSpecResponse = await fetch(
          `/api/generate/render-spec?effect_image_id=${nextEffectImageId}`,
          { cache: "no-store" },
        );
        const renderSpecPayload = (await renderSpecResponse.json()) as {
          success?: boolean;
          error?: string;
          renderSpec?: RouteGRenderSpec;
        };

        if (!renderSpecResponse.ok || renderSpecPayload.success === false || !renderSpecPayload.renderSpec) {
          throw new Error(renderSpecPayload.error ?? "Render spec is not ready.");
        }

        const {
          rgbaFile,
          maskFile,
          orientationCheck,
        } = await renderRouteGArtifacts(renderSpecPayload.renderSpec);
        const artifactForm = new FormData();
        artifactForm.set("effect_image_id", nextEffectImageId);
        artifactForm.set("rgba", rgbaFile);
        artifactForm.set("mask", maskFile);
        if (orientationCheck) {
          artifactForm.set("orientation_check", JSON.stringify(orientationCheck));
        }

        const uploadResponse = await fetch("/api/generate/render-artifacts", {
          method: "POST",
          body: artifactForm,
        });
        const uploadPayload = (await uploadResponse.json()) as { success?: boolean; error?: string };

        if (!uploadResponse.ok || uploadPayload.success === false) {
          throw new Error(uploadPayload.error ?? "Failed to upload render artifacts.");
        }

        renderAttemptedRef.current = nextEffectImageId;
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Browser rendering failed for Route G.";
        await uploadRenderFailure(nextEffectImageId, message);
        setErrorMessage(message);
        toast.error(message);
      } finally {
        renderInFlightRef.current = false;
      }
    }

    async function pollStatus() {
      if (!active) {
        return;
      }

      try {
        const response = await fetch(`/api/generate/status?plan_id=${planId}`, {
          cache: "no-store",
        });
        const payload = (await response.json()) as StatusPayload;

        if (!response.ok || payload.success === false) {
          return;
        }

        setStage(payload.stage ?? "analyzing");
        setPreviewUrl(payload.previewUrl ?? null);
        setFinalImageUrl(payload.imageUrl ?? null);
        setCurrentItem(payload.currentItem ?? undefined);
        setCurrentIndex(payload.currentIndex ?? undefined);
        setTotalItems(payload.totalItems ?? undefined);
        setPipelineMode(payload.pipelineMode ?? null);

        if (payload.errorMessage) {
          setErrorMessage(payload.errorMessage);
        }

        if (
          payload.clientRenderRequired &&
          payload.stage === "awaiting_client_render" &&
          effectImageIdRef.current
        ) {
          await triggerRouteGRender(effectImageIdRef.current);
        }

        if (payload.status === "failed" || (payload.stage === "done" && payload.imageUrl)) {
          if (timer) {
            window.clearInterval(timer);
          }
          setIsBootstrapping(false);
        }
      } catch {
        // Ignore transient polling errors.
      }
    }

    async function startGeneration() {
      try {
        const response = await fetch("/api/generate/effect-image", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            plan_id: planId,
            pipeline_mode: requestedPipelineMode ?? undefined,
          }),
        });
        const payload = (await response.json()) as StartGenerationPayload;

        if (!response.ok || payload.success === false || !payload.effectImageId) {
          throw new Error(payload.reason ?? payload.error ?? "创建渲染任务失败");
        }

        if (payload.fallbackReason) {
          toast.info(payload.fallbackReason);
        }

        setPipelineMode(payload.pipelineMode ?? null);
        effectImageIdRef.current = payload.effectImageId;
        setIsBootstrapping(false);
        await pollStatus();
        timer = window.setInterval(() => {
          void pollStatus();
        }, 2000);
      } catch (error) {
        const message = error instanceof Error ? error.message : "创建渲染任务失败";
        setErrorMessage(message);
        setIsBootstrapping(false);
        toast.error(message);
      }
    }

    void startGeneration();

    return () => {
      active = false;
      if (timer) {
        window.clearInterval(timer);
      }
    };
  }, [planId, requestedPipelineMode]);

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 md:px-8">
      <div className="flex items-center justify-between gap-3">
        <Button asChild variant="outline">
          <Link href={planId ? `/furnishing/${planId}` : "/dashboard"}>
            <ArrowLeft className="h-4 w-4" />
            返回软装清单
          </Link>
        </Button>
      </div>

      {errorMessage ? (
        <Card className="border-destructive/20 bg-card">
          <CardHeader>
            <CardTitle>生成失败</CardTitle>
            <CardDescription>{errorMessage}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild>
              <Link href={planId ? `/furnishing/${planId}` : "/dashboard"}>
                回到方案继续调整
              </Link>
            </Button>
          </CardContent>
        </Card>
      ) : finalImageUrl && stage === "done" ? (
        <Card className="overflow-hidden border-border bg-card">
          <CardHeader>
            <CardTitle className="text-2xl font-serif">效果图已准备完成</CardTitle>
            <CardDescription>
              {pipelineMode === "route_g"
                ? "Route G 已完成 3D 重建、浏览器渲染、合成与调和。"
                : "Route F 已完成空间分析与局部生成。"}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="relative aspect-[4/3] overflow-hidden rounded-3xl border border-border bg-muted/30">
              <Image
                src={finalImageUrl}
                alt="Final effect image"
                fill
                className="object-cover"
                unoptimized
              />
            </div>
            <div className="flex flex-wrap gap-3">
              <Button asChild>
                <Link href={planId ? `/furnishing/${planId}` : "/dashboard"}>
                  返回软装清单
                </Link>
              </Button>
              <Button asChild variant="outline">
                <a href={finalImageUrl} target="_blank" rel="noreferrer">
                  打开原图
                </a>
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : isBootstrapping ? (
        <Card className="border-border bg-card">
          <CardContent className="flex min-h-[320px] flex-col items-center justify-center gap-4">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
            <p className="text-sm text-muted-foreground">正在创建渲染任务...</p>
          </CardContent>
        </Card>
      ) : (
        <ProgressiveLoading
          stage={stage}
          currentItem={currentItem}
          currentIndex={currentIndex}
          totalItems={totalItems}
          previewUrl={previewUrl ?? undefined}
        />
      )}
    </main>
  );
}
