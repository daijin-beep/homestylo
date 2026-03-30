"use client";

import Image from "next/image";
import { motion } from "framer-motion";
import { CheckCircle2, LoaderCircle, Sparkles } from "lucide-react";

export type ProgressiveStage =
  | "analyzing"
  | "reconstructing"
  | "preparing"
  | "awaiting_client_render"
  | "rendering"
  | "compositing"
  | "refining"
  | "generating"
  | "done";

interface ProgressiveLoadingProps {
  stage: ProgressiveStage;
  currentItem?: string;
  currentIndex?: number;
  totalItems?: number;
  previewUrl?: string;
}

const STAGES: ProgressiveStage[] = [
  "analyzing",
  "reconstructing",
  "awaiting_client_render",
  "compositing",
  "refining",
  "done",
];

function getStageIndex(stage: ProgressiveStage) {
  const index = STAGES.indexOf(stage);
  return index >= 0 ? index : 0;
}

function getStageCopy({
  stage,
  currentItem,
  currentIndex,
  totalItems,
}: Omit<ProgressiveLoadingProps, "previewUrl">) {
  switch (stage) {
    case "analyzing":
      return "正在分析房间相机和空间信息...";
    case "reconstructing":
      return "正在准备商品抠图并生成 3D 模型...";
    case "preparing":
      return "正在准备渲染参数...";
    case "awaiting_client_render":
      return "正在使用浏览器隐藏画布渲染家具 RGBA 图层...";
    case "rendering":
      return "已收到渲染结果，正在提交并继续处理...";
    case "compositing":
      return "正在将 3D 渲染结果合成到房间照片中...";
    case "refining":
      return "正在修正边缘、光照和接触阴影...";
    case "generating":
      return `AI 正在生成 ${currentItem ?? "家具"} ... (${currentIndex ?? 1}/${totalItems ?? 1})`;
    case "done":
      return "已完成。";
    default:
      return "正在处理中...";
  }
}

export function ProgressiveLoading({
  stage,
  currentItem,
  currentIndex,
  totalItems,
  previewUrl,
}: ProgressiveLoadingProps) {
  const activeIndex = getStageIndex(stage);
  const copy = getStageCopy({ stage, currentItem, currentIndex, totalItems });

  return (
    <div className="space-y-6 rounded-[28px] border border-border bg-card/95 p-6 shadow-sm">
      <div className="flex items-center gap-3">
        {stage === "done" ? (
          <CheckCircle2 className="h-6 w-6 text-emerald-600" />
        ) : (
          <LoaderCircle className="h-6 w-6 animate-spin text-primary" />
        )}
        <motion.p
          key={`${stage}-${currentItem ?? ""}-${currentIndex ?? 0}`}
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.24 }}
          className="text-lg font-medium text-foreground"
        >
          {copy}
        </motion.p>
      </div>

      <div className="overflow-hidden rounded-[24px] border border-border bg-muted/30">
        {previewUrl ? (
          <div className="relative aspect-[4/3]">
            <Image
              src={previewUrl}
              alt="Generation preview"
              fill
              className="object-cover"
              unoptimized
            />
            <div className="absolute right-4 top-4 rounded-full bg-black/65 px-3 py-1 text-xs font-medium text-white">
              {stage === "done" ? "已完成" : "处理中"}
            </div>
          </div>
        ) : (
          <div className="flex aspect-[4/3] flex-col items-center justify-center gap-3 bg-[radial-gradient(circle_at_top,_rgba(224,123,60,0.18),_transparent_55%),linear-gradient(135deg,#fbf7f1,#efe4d3)] text-center">
            <Sparkles className="h-10 w-10 text-primary" />
            <p className="max-w-sm px-6 text-sm text-muted-foreground">
              {stage === "done"
                ? "效果图已经生成完成，可以查看最终结果。"
                : "系统正在依次完成空间分析、3D 渲染、图层合成和调和处理。"}
            </p>
          </div>
        )}
      </div>

      <div className="grid grid-cols-6 gap-2">
        {STAGES.map((item, index) => {
          const isActive = index === activeIndex;
          const isCompleted = index < activeIndex;

          return (
            <div
              key={item}
              className={`h-2 rounded-full transition-colors ${
                isCompleted
                  ? "bg-emerald-500"
                  : isActive
                    ? "bg-primary"
                    : "bg-muted"
              }`}
            />
          );
        })}
      </div>
    </div>
  );
}
