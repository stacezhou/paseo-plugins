import { createElement, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { PanResponder, Platform, View } from "react-native";
import { PANE_HANDLE_WIDTH } from "./pane-layout";

interface PointerTarget {
  setPointerCapture(id: number): void;
  releasePointerCapture(id: number): void;
}

export function PaneResizeHandle({ label, value, min, max, color, activeColor, onResize, onReset }: {
  label: string;
  value: number;
  min: number;
  max: number;
  color: string;
  activeColor: string;
  onResize: (delta: number) => void;
  onReset: () => void;
}) {
  const drag = useRef<{ id: number; x: number } | null>(null);
  const resize = useRef(onResize);
  resize.current = onResize;
  const [active, setActive] = useState(false);
  const previousDx = useRef(0);
  const responder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onPanResponderGrant: () => { previousDx.current = 0; setActive(true); },
    onPanResponderMove: (_, gesture) => {
      resize.current(gesture.dx - previousDx.current);
      previousDx.current = gesture.dx;
    },
    onPanResponderRelease: () => setActive(false),
    onPanResponderTerminate: () => setActive(false),
  }), []);

  if (Platform.OS !== "web") {
    return <View accessibilityLabel={label} {...responder.panHandlers} style={{ width: PANE_HANDLE_WIDTH, alignItems: "center", justifyContent: "center", backgroundColor: active ? activeColor : undefined }}>
      <View style={{ width: 2, height: 32, backgroundColor: color, borderRadius: 1 }} />
    </View>;
  }

  return createElement("div", {
    role: "separator",
    tabIndex: 0,
    "aria-label": label,
    "aria-orientation": "vertical",
    "aria-valuemin": Math.round(min),
    "aria-valuemax": Math.round(max),
    "aria-valuenow": Math.round(value),
    title: "拖动调整列宽 · 方向键微调 · 双击恢复默认",
    style: { flex: `0 0 ${PANE_HANDLE_WIDTH}px`, cursor: "col-resize", touchAction: "none", userSelect: "none", display: "flex", alignItems: "center", justifyContent: "center", backgroundColor: active ? activeColor : undefined },
    onFocus: () => setActive(true),
    onBlur: () => { if (!drag.current) setActive(false); },
    onPointerDown: (event: PointerEvent<PointerTarget>) => {
      if (event.button !== 0 || drag.current) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { id: event.pointerId, x: event.clientX };
      setActive(true);
    },
    onPointerMove: (event: PointerEvent<PointerTarget>) => {
      if (drag.current?.id !== event.pointerId) return;
      resize.current(event.clientX - drag.current.x);
      drag.current.x = event.clientX;
    },
    onPointerUp: (event: PointerEvent<PointerTarget>) => {
      if (drag.current?.id !== event.pointerId) return;
      drag.current = null;
      event.currentTarget.releasePointerCapture(event.pointerId);
      setActive(false);
    },
    onPointerCancel: () => { drag.current = null; setActive(false); },
    onLostPointerCapture: () => { drag.current = null; setActive(false); },
    onDoubleClick: onReset,
    onKeyDown: (event: KeyboardEvent) => {
      const step = event.shiftKey ? 48 : 16;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        resize.current(event.key === "ArrowLeft" ? -step : step);
      } else if (event.key === "Enter") {
        event.preventDefault();
        onReset();
      }
    },
  }, createElement("div", { style: { width: 2, height: 32, borderRadius: 1, backgroundColor: color, pointerEvents: "none" } }));
}
