import { AnimatePresence, motion } from "framer-motion";
import { Check, ChevronDown } from "lucide-react";
import { useEffect, useRef } from "react";

export interface QuickSelectOption {
  value: string;
  label: string;
  hint?: string;
}

interface QuickSelectProps {
  id: string;
  value: string;
  options: QuickSelectOption[];
  isOpen: boolean;
  onToggle: (id: string) => void;
  onClose: () => void;
  onChange: (value: string) => void;
  title?: string;
}

export default function QuickSelect({
  id,
  value,
  options,
  isOpen,
  onToggle,
  onClose,
  onChange,
  title,
}: QuickSelectProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const selected = options.find((o) => o.value === value) || options[0];

  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };

    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, onClose]);

  return (
    <div ref={wrapRef} className="relative inline-block">
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          window.electronAPI.setInteractiveMouseEvents();
          onToggle(id);
        }}
        title={title}
        className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] border-0 outline-none transition-colors duration-150 ${
          isOpen
            ? "bg-muted text-foreground"
            : "bg-muted/70 hover:bg-muted text-foreground"
        }`}
      >
        <span className="truncate max-w-[92px]">{selected?.label ?? value}</span>
        <ChevronDown
          className={`h-2.5 w-2.5 text-muted-foreground transition-transform duration-150 ${
            isOpen ? "rotate-180" : ""
          }`}
        />
      </button>

      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0, y: -4, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.97 }}
            transition={{ duration: 0.12, ease: "easeOut" }}
            onMouseDown={(e) => e.stopPropagation()}
            onMouseEnter={() => window.electronAPI.setInteractiveMouseEvents()}
            className="absolute left-0 top-full mt-1.5 min-w-[148px] max-w-[265px] max-h-[210px] overflow-y-auto rounded-md bg-zinc-900/95 backdrop-blur-md border border-border/70 shadow-xl p-1 z-[120]"
          >
            {options.map((opt) => {
              const active = opt.value === value;
              return (
                <button
                  key={opt.value}
                  title={opt.value}
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onChange(opt.value);
                    onClose();
                  }}
                  className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded text-left text-[10px] border-0 transition-colors duration-100 ${
                    active
                      ? "bg-primary/20 text-foreground font-medium"
                      : "bg-transparent text-foreground/85 hover:bg-muted/70"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate">{opt.label}</div>
                    {opt.hint && (
                      <div className="text-[9px] text-muted-foreground truncate">
                        {opt.hint}
                      </div>
                    )}
                  </div>
                  {active && (
                    <Check className="h-3 w-3 text-emerald-400 flex-shrink-0" />
                  )}
                </button>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
