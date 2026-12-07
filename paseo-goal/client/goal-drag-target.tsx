import { createElement, type DragEvent, type ReactNode } from "react";
import { Platform } from "react-native";

type GoalDragEvent<T = unknown> = Omit<DragEvent<T>, "dataTransfer"> & {
  dataTransfer: { effectAllowed: string; dropEffect: string; setData(type: string, value: string): void };
};

export interface GoalDragTargetProps {
  goalId: string | null;
  enabled: boolean;
  highlight?: string;
  dragging?: boolean;
  onStart: (goalId: string, dependency: boolean) => void;
  onHover: (goalId: string | null, dependency: boolean) => boolean;
  onLeave: (goalId: string | null) => void;
  onDrop: (goalId: string | null, dependency: boolean) => void;
  onEnd: () => void;
  children: ReactNode;
}

// Use a DOM wrapper on web: React Native's View filters HTML drag event props.
// Native targets retain the existing hierarchy/dependency controls in the inspector.
export function GoalDragTarget({ goalId, enabled, highlight, dragging, onStart, onHover, onLeave, onDrop, onEnd, children }: GoalDragTargetProps) {
  if (Platform.OS !== "web") return children;
  return createElement("div", {
    "data-goal-drag-id": goalId ?? "root",
    draggable: enabled && goalId !== null,
    style: {
      display: "flex",
      flexDirection: "column",
      minWidth: 0,
      flexShrink: 0,
      outline: highlight ? `2px solid ${highlight}` : undefined,
      outlineOffset: -2,
      opacity: dragging ? 0.55 : 1,
      cursor: enabled && goalId !== null ? "grab" : undefined,
    },
    onDragStart: (event: GoalDragEvent) => {
      if (!enabled || goalId === null) {
        event.preventDefault();
        return;
      }
      event.stopPropagation();
      event.dataTransfer.effectAllowed = "all";
      event.dataTransfer.setData("application/x-paseo-goal", goalId);
      event.dataTransfer.setData("text/plain", goalId);
      onStart(goalId, event.ctrlKey);
    },
    onDragOver: (event: GoalDragEvent) => {
      if (!enabled) return;
      const allowed = onHover(goalId, event.ctrlKey);
      // Prevent the browser navigating to dragged text, including invalid internal drops.
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = allowed ? event.ctrlKey ? "link" : "move" : "none";
    },
    onDragLeave: (event: GoalDragEvent<{ contains(node: unknown): boolean }>) => {
      if (!event.currentTarget.contains(event.relatedTarget)) onLeave(goalId);
    },
    onDrop: (event: GoalDragEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (enabled) onDrop(goalId, event.ctrlKey);
      else onEnd();
    },
    onDragEnd: onEnd,
  }, children);
}
