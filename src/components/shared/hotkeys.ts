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

const isMac =
  typeof navigator !== "undefined"
    ? /Mac/i.test(navigator.platform || navigator.userAgent)
    : typeof process !== "undefined" && process.platform === "darwin";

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

export function formatAccelerator(accel: string): string {
  if (!accel) return "";
  const parts = normalizeAccelerator(accel).split("+");
  const mapped = parts.map((p) => {
    switch (p) {
      case "CommandOrControl":
        return isMac ? "⌘" : "Ctrl";
      case "Control":
        return isMac ? "⌃" : "Ctrl";
      case "Alt":
        return isMac ? "⌥" : "Alt";
      case "Shift":
        return isMac ? "⇧" : "Shift";
      case "Enter":
        return isMac ? "↵" : "Enter";
      case "Up":
        return "↑";
      case "Down":
        return "↓";
      case "Left":
        return "←";
      case "Right":
        return "→";
      default:
        return p;
    }
  });
  return isMac ? mapped.join("") : mapped.join("+");
}

const CODE_KEY_MAP: Record<string, string> = {
  Backslash: "\\",
  Slash: "/",
  Enter: "Enter",
  Space: "Space",
  Minus: "-",
  Equal: "=",
  Comma: ",",
  Period: ".",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backquote: "`",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Tab: "Tab",
};

/**
 * Converts a browser KeyboardEvent into a normalized Electron accelerator.
 * Returns null if only modifiers were pressed or no primary modifier is held
 * (except for F1–F12 function keys).
 */
export function eventToAccelerator(e: KeyboardEvent): string | null {
  const ignore = new Set(["Meta", "Control", "Shift", "Alt", "OS", "CapsLock"]);
  if (ignore.has(e.key)) return null;

  let key: string | null = null;
  if (/^F([1-9]|1[0-2])$/.test(e.key)) {
    key = e.key;
  } else if (e.code.startsWith("Key") && e.code.length === 4) {
    key = e.code.slice(3).toUpperCase();
  } else if (e.code.startsWith("Digit") && e.code.length === 6) {
    key = e.code.slice(5);
  } else if (CODE_KEY_MAP[e.code]) {
    key = CODE_KEY_MAP[e.code];
  } else if (e.key.length === 1) {
    key = e.key.toUpperCase();
  }
  if (!key) return null;

  const mods: string[] = [];
  if (e.metaKey || e.ctrlKey) mods.push("CommandOrControl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");

  const isFunctionKey = /^F([1-9]|1[0-2])$/.test(key);
  if (mods.length === 0 && !isFunctionKey) return null;

  return [...mods, key].join("+");
}
