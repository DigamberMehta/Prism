export type ShortcutAction =
  | "toggleWindow"
  | "toggleLiveAudio"
  | "toggleScreenWatch"
  | "opacityUp"
  | "opacityDown"
  | "toggleLogs"
  | "screenshot"
  | "reset"
  | "audioOnly"
  | "moveLeft"
  | "moveRight"
  | "moveUp"
  | "moveDown"
  | "quit";

export type ShortcutMap = Record<ShortcutAction, string>;

export interface ShortcutMeta {
  action: ShortcutAction;
  label: string;
  group: "global" | "window";
  defaultKey: string;
}

export const SHORTCUT_META: ShortcutMeta[] = [
  { action: "toggleWindow", label: "Show / Hide overlay", group: "global", defaultKey: "CommandOrControl+\\" },
  { action: "toggleLiveAudio", label: "Toggle Live audio", group: "global", defaultKey: "CommandOrControl+Shift+A" },
  { action: "toggleScreenWatch", label: "Toggle Screen watch", group: "global", defaultKey: "CommandOrControl+Shift+L" },
  { action: "opacityUp", label: "Opacity +10%", group: "global", defaultKey: "CommandOrControl+Shift+Up" },
  { action: "opacityDown", label: "Opacity −10%", group: "global", defaultKey: "CommandOrControl+Shift+Down" },
  { action: "toggleLogs", label: "Toggle Logs tab", group: "global", defaultKey: "CommandOrControl+I" },
  { action: "screenshot", label: "Screenshot / Live snapshot", group: "window", defaultKey: "CommandOrControl+Enter" },
  { action: "reset", label: "Reset & cancel request", group: "window", defaultKey: "CommandOrControl+R" },
  { action: "audioOnly", label: "Send audio only", group: "window", defaultKey: "CommandOrControl+/" },
  { action: "moveLeft", label: "Move window left", group: "window", defaultKey: "CommandOrControl+Left" },
  { action: "moveRight", label: "Move window right", group: "window", defaultKey: "CommandOrControl+Right" },
  { action: "moveUp", label: "Move window up", group: "window", defaultKey: "CommandOrControl+Up" },
  { action: "moveDown", label: "Move window down", group: "window", defaultKey: "CommandOrControl+Down" },
  { action: "quit", label: "Quit app", group: "window", defaultKey: "CommandOrControl+Q" },
];

export const DEFAULT_SHORTCUTS: ShortcutMap = SHORTCUT_META.reduce((acc, item) => {
  acc[item.action] = item.defaultKey;
  return acc;
}, {} as ShortcutMap);

export function normalizeAccelerator(accel: string): string {
  return accel
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const lower = p.toLowerCase();
      if (lower === "cmdorctrl" || lower === "commandorcontrol" || lower === "cmd" || lower === "command" || lower === "meta") {
        return "CommandOrControl";
      }
      if (lower === "ctrl" || lower === "control") return "Control";
      if (lower === "opt" || lower === "option" || lower === "alt") return "Alt";
      if (lower === "shift") return "Shift";
      if (lower === "return" || lower === "enter") return "Enter";
      if (lower === "arrowup" || lower === "up") return "Up";
      if (lower === "arrowdown" || lower === "down") return "Down";
      if (lower === "arrowleft" || lower === "left") return "Left";
      if (lower === "arrowright" || lower === "right") return "Right";
      if (lower === "space" || lower === " ") return "Space";
      if (p.length === 1) return p.toUpperCase();
      return p;
    })
    .join("+");
}
