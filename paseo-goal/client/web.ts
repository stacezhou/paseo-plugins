import { createElement, useEffect, useRef } from "react";
import { Animated, Platform, type TextStyle } from "react-native";

interface WebStyleNode {
  id: string;
  textContent: string | null;
}

interface WebDocumentLike {
  getElementById(id: string): WebStyleNode | null;
  createElement(tag: string): WebStyleNode;
  head?: { appendChild(node: WebStyleNode): void };
}

interface WebWindowLike {
  addEventListener(type: string, listener: (event: { key?: string }) => void): void;
  removeEventListener(type: string, listener: (event: { key?: string }) => void): void;
}

const STYLE_TAG_ID = "paseo-goal-shimmer-style";

function ensureShimmerStyleInjected(): void {
  if (Platform.OS !== "web") return;
  const g = globalThis as { document?: WebDocumentLike };
  const doc = g.document;
  if (!doc || !doc.head) return;
  if (doc.getElementById(STYLE_TAG_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_TAG_ID;
  style.textContent = "@keyframes paseoGoalWorkingShimmer{0%{background-position:200% 50%}100%{background-position:-200% 50%}}";
  doc.head.appendChild(style);
}

function shimmerGradient(tone: "default" | "warning", isDark: boolean): string {
  if (tone === "warning") {
    return isDark
      ? "linear-gradient(90deg, #e09a2b 0%, #e09a2b 36%, #ffe3a3 50%, #e09a2b 64%, #e09a2b 100%)"
      : "linear-gradient(90deg, #b86a00 0%, #b86a00 36%, #f59e0b 50%, #b86a00 64%, #b86a00 100%)";
  }
  return isDark
    ? "linear-gradient(90deg, #8b92a2 0%, #8b92a2 36%, #ffffff 50%, #8b92a2 64%, #8b92a2 100%)"
    : "linear-gradient(90deg, #646b78 0%, #646b78 36%, #111317 50%, #646b78 64%, #646b78 100%)";
}

function NativePulseText({
  text,
  fontSize,
  fallbackColor,
}: {
  text: string;
  fontSize: number;
  fallbackColor: string;
}) {
  const opacity = useRef(new Animated.Value(0.62)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 1, duration: 900, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 0.62, duration: 900, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [opacity]);

  return createElement(
    Animated.Text,
    { style: { fontSize, fontWeight: "500", color: fallbackColor, opacity }, numberOfLines: 1 },
    text,
  );
}

export function ShimmerText({
  text,
  tone = "default",
  isDark,
  fontSize = 11.5,
  fallbackColor,
}: {
  text: string;
  tone?: "default" | "warning";
  isDark: boolean;
  fontSize?: number;
  fallbackColor: string;
}) {
  useEffect(() => {
    if (Platform.OS === "web") ensureShimmerStyleInjected();
  }, []);

  if (Platform.OS !== "web") {
    return createElement(NativePulseText, { text, fontSize, fallbackColor });
  }

  ensureShimmerStyleInjected();
  return createElement(
    "span",
    {
      style: {
        display: "inline-block",
        fontSize,
        fontWeight: 500,
        letterSpacing: "-0.01em",
        lineHeight: 1.15,
        whiteSpace: "nowrap",
        userSelect: "none",
        backgroundImage: shimmerGradient(tone, isDark),
        backgroundSize: "200% 100%",
        WebkitBackgroundClip: "text",
        backgroundClip: "text",
        color: "transparent",
        WebkitTextFillColor: "transparent",
        animation: "paseoGoalWorkingShimmer 2.4s linear infinite",
      },
    },
    text,
  );
}

export function useWebEscapeKey(enabled: boolean, onEscape: () => void): void {
  const callbackRef = useRef(onEscape);
  callbackRef.current = onEscape;

  useEffect(() => {
    if (Platform.OS !== "web" || !enabled) return;
    const g = globalThis as { window?: WebWindowLike };
    const win = g.window;
    if (!win?.addEventListener) return;
    const handler = (event: { key?: string }) => {
      if (event.key === "Escape") callbackRef.current();
    };
    win.addEventListener("keydown", handler);
    return () => win.removeEventListener("keydown", handler);
  }, [enabled]);
}

export function extractEventModifiers(event: unknown): { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean } {
  if (Platform.OS !== "web" || !event || typeof event !== "object") {
    return { shiftKey: false, metaKey: false, ctrlKey: false };
  }
  const ev = event as {
    shiftKey?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
    nativeEvent?: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean };
  };
  return {
    shiftKey: Boolean(ev.shiftKey ?? ev.nativeEvent?.shiftKey),
    metaKey: Boolean(ev.metaKey ?? ev.nativeEvent?.metaKey),
    ctrlKey: Boolean(ev.ctrlKey ?? ev.nativeEvent?.ctrlKey),
  };
}

export function borderlessInputStyle(): TextStyle {
  return (Platform.OS === "web" ? { outlineStyle: "none" } : {}) as TextStyle;
}
