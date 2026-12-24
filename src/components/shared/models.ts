import type { QuickSelectOption } from "./QuickSelect";

export type CustomModels = { ai: QuickSelectOption[]; live: QuickSelectOption[] };
export const emptyModels: CustomModels = { ai: [], live: [] };

export const AI_MODEL_QUICK_OPTIONS = [
  { value: "gemini-helium", label: "Helium", hint: "Fastest" },
  { value: "gemini-4-hydrogen", label: "4 Hydrogen", hint: "Fast coding" },
  { value: "gemini-4-neon", label: "4 Neon", hint: "Balanced" },
  { value: "gemini-4-carbon", label: "4 Carbon", hint: "Deepest" },
  { value: "gemini-3.5-flash-lite", label: "3.5 Flash-Lite", hint: "3.x fast" },
  { value: "gemini-3.6-flash", label: "3.6 Flash", hint: "3.x coding" },
  { value: "gemini-3.5-pro", label: "3.5 Pro", hint: "3.x pro" },
  { value: "gemini-3-pro-preview", label: "3 Pro Preview" },
];

export const DIRECT_AUDIO_MODE_ID = "gemini-3.8-flash-direct";

export const LIVE_MODEL_QUICK_OPTIONS = [
  { value: DIRECT_AUDIO_MODE_ID, label: "Direct 3.8 Flash", hint: "Audio → text API" },
  { value: "gemini-transcribe-live-1", label: "Transcribe 1", hint: "Stream → AI text" },
  { value: "gemini-4-live", label: "4 Live", hint: "Billed audio" },
  { value: "gemini-live-1", label: "Live 1", hint: "Billed audio" },
  { value: "gemini-3.8-live", label: "3.8 Live", hint: "Billed audio" },
  ...AI_MODEL_QUICK_OPTIONS.map(option => ({ ...option, hint: "Clips → text" })),
];

export function modeDescription(model: string) {
  if (model === DIRECT_AUDIO_MODE_ID) return "Standard Gemini API · gemini-3.8-flash direct audio → text";
  if (model === "gemini-transcribe-live-1") return "Streaming transcript → AI model · Text only";
  if (["gemini-4-live", "gemini-live-1", "gemini-3.8-live"].includes(model)) {
    return "Native Live · Audio output is billed even when muted";
  }
  return "Speech clips · Text replies only";
}

export function modelOptions(builtins: QuickSelectOption[], custom: QuickSelectOption[], active: string) {
  const options = [...builtins, ...custom.filter(c => !builtins.some(b => b.value === c.value))];
  if (!options.some(option => option.value === active)) {
    options.push({ value: active, label: active });
  }
  return options;
}
