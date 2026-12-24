import { Check, Copy } from "lucide-react";
import { useState } from "react";
import LoadingDots from "./LoadingDots";
import ReactMarkdown from "react-markdown";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { oneDark } from "react-syntax-highlighter/dist/cjs/styles/prism";
import remarkGfm from "remark-gfm";

const transparentOneDark: Record<string, any> = Object.entries(oneDark).reduce(
  (acc, [selector, style]) => {
    acc[selector] = { ...(style as any), background: "transparent" };
    return acc;
  },
  {} as Record<string, any>,
);

function copyTextFallback(text: string): boolean {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function normalizeLanguage(raw: string): string {
  const lower = (raw || "").trim().toLowerCase();
  const map: Record<string, string> = {
    "c++": "cpp",
    "cc": "cpp",
    "cxx": "cpp",
    "c#": "csharp",
    cs: "csharp",
    js: "javascript",
    jsx: "jsx",
    mjs: "javascript",
    ts: "typescript",
    tsx: "tsx",
    py: "python",
    sh: "bash",
    shell: "bash",
    zsh: "bash",
    yml: "yaml",
    md: "markdown",
    html: "markup",
    xml: "markup",
    kt: "kotlin",
    rb: "ruby",
    rs: "rust",
    golang: "go",
    "objective-c": "objectivec",
    objc: "objectivec",
  };
  return map[lower] || lower || "text";
}

export const TURN_SEPARATOR = "\n\n<!--cass-turn-->\n\n";

export function splitAnswerTurns(markdown: string): string[] {
  return markdown
    .split(/<!--cass-turn-->/g)
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeMarkdown(input: string): string {
  // Repair common streaming / Live-transcription markdown issues without breaking code blocks:
  // 1. Put opening/closing ``` fences on their own lines if glued onto prose or code.
  // 2. Auto-close unclosed code fences before multi-turn `---` dividers.
  // 3. Ensure blank line before ATX headings (# .. ######) outside code fences.
  // 4. Normalize CRLF -> LF.
  const src = input.replace(/\r\n/g, "\n").replace(/<!--cass-turn-->/g, "");
  const rawLines = src.split("\n");
  const out: string[] = [];
  let inFence = false;

  const pushHeadingGap = () => {
    if (out.length > 0 && out[out.length - 1].trim() !== "") {
      out.push("");
    }
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const trimmed = line.trim();

    if (inFence) {
      // If a multi-turn divider appears while still inside an interrupted fence, close the fence first
      if (
        trimmed === "---" &&
        (out.length === 0 || out[out.length - 1].trim() === "") &&
        (i + 1 >= rawLines.length || rawLines[i + 1].trim() === "")
      ) {
        out.push("```");
        out.push("");
        out.push("---");
        inFence = false;
        continue;
      }

      // Closing fence glued to end of a line, e.g. "}```"
      const gluedClose = /^(.*?)```(?:\s*)$/.exec(line);
      if (gluedClose && gluedClose[1].trim().length > 0) {
        out.push(gluedClose[1]);
        out.push("```");
        inFence = false;
        continue;
      }

      // Normal closing fence line
      if (/^```(?:\s*)$/.test(trimmed)) {
        out.push("```");
        inFence = false;
        continue;
      }

      out.push(line);
      continue;
    }

    // Outside code fence:
    // Opening fence glued onto end of prose, e.g. "Example:```java"
    const gluedOpen = /^([^\n`]*\S)\s*```([A-Za-z0-9_+#.-]*)(?:\s*)$/.exec(line);
    if (gluedOpen) {
      out.push(gluedOpen[1]);
      out.push("");
      out.push("```" + (gluedOpen[2] || ""));
      inFence = true;
      continue;
    }

    // Opening fence with prose immediately following closing fence on same line: "```Next"
    if (/^```[A-Za-z0-9_+#.-]*(?:\s*)$/.test(trimmed)) {
      pushHeadingGap();
      out.push(trimmed);
      inFence = true;
      continue;
    }

    // Ensure ATX headings (# through ######) have a blank line before them
    if (/^#{1,6}\s+\S/.test(trimmed)) {
      pushHeadingGap();
      out.push(trimmed);
      continue;
    }

    out.push(line);
  }

  return out.join("\n");
}

function CodeBlock({
  language,
  code,
}: {
  language: string;
  code: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    let ok = false;
    try {
      await navigator.clipboard.writeText(code);
      ok = true;
    } catch {
      ok = copyTextFallback(code);
    }
    if (!ok) {
      ok = copyTextFallback(code);
    }
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div className="my-2 rounded-md border border-border/50 bg-zinc-950/60 overflow-hidden">
      <div className="flex items-center justify-between px-2.5 py-1 bg-zinc-900/80 border-b border-border/40 select-none">
        <span className="text-[10px] font-mono uppercase tracking-wide text-muted-foreground">
          {language || "code"}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border-0 transition-colors duration-150 ${
            copied
              ? "bg-emerald-500/20 text-emerald-300"
              : "bg-muted/50 hover:bg-muted text-foreground/85"
          }`}
          title="Copy code"
        >
          {copied ? (
            <>
              <Check className="h-2.5 w-2.5" />
              <span>Copied</span>
            </>
          ) : (
            <>
              <Copy className="h-2.5 w-2.5" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <div className="px-2.5 py-2 overflow-x-auto select-text">
        <SyntaxHighlighter
          style={transparentOneDark}
          customStyle={{
            margin: 0,
            padding: 0,
            fontSize: "11px",
            lineHeight: "1.45",
            userSelect: "text",
            WebkitUserSelect: "text",
          }}
          PreTag="div"
          language={language || "text"}
        >
          {code}
        </SyntaxHighlighter>
      </div>
    </div>
  );
}

export function extractMiniCardText(markdown: string): string {
  // Show ONLY the opening ready-to-speak paragraph of the LATEST answer
  const parts = splitAnswerTurns(markdown);
  const latest = (parts[parts.length - 1] || markdown).trim();
  const lines = latest.replace(/\r\n/g, "\n").split("\n");
  const picked: string[] = [];
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      if (picked.length > 0) break;
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    // Skip leading Follow-up label or ATX headings when grabbing the spoken paragraph
    if (picked.length === 0) {
      if (!trimmed || /^\*\*Follow-up:\*\*/i.test(trimmed) || /^#{1,6}\s/.test(trimmed)) {
        continue;
      }
      picked.push(trimmed);
      continue;
    }
    if (!trimmed) break; // stop after first complete paragraph
    if (/^#{1,6}\s/.test(trimmed)) break;
    picked.push(trimmed);
  }

  return picked.length > 0 ? picked.join(" ") : latest.slice(0, 320);
}

export const MarkdownSection = ({
  content,
  isLoading,
  fontSizePx = 12,
  miniMode = false,
}: {
  content: string | null;
  isLoading: boolean;
  fontSizePx?: number;
  miniMode?: boolean;
}) => {
  const effectiveContent =
    content && miniMode ? extractMiniCardText(content) : content;
  const codeFontPx = Math.max(10, fontSizePx - 1);

  return (
    <div className="space-y-2 select-text">
      {isLoading && !effectiveContent ? (
        <div className="w-full flex flex-row items-center justify-start">
          <LoadingDots size={4} color={"#FAFAFA"} gap={4} />
        </div>
      ) : effectiveContent ? (
        <div
          className="w-full leading-relaxed text-foreground/95 break-words"
          style={{ fontSize: `${fontSizePx}px` }}
        >
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              h1: ({ node, ...props }) => (
                <h1
                  className="font-bold text-foreground mt-3 mb-1.5 pb-1 border-b border-border/50 first:mt-0"
                  style={{ fontSize: `${fontSizePx + 2}px` }}
                  {...props}
                />
              ),
              h2: ({ node, ...props }) => (
                <h2
                  className="font-semibold text-foreground mt-3 mb-1.5 first:mt-0"
                  style={{ fontSize: `${fontSizePx + 1}px` }}
                  {...props}
                />
              ),
              h3: ({ node, ...props }) => (
                <h3
                  className="font-semibold text-sky-300 mt-2.5 mb-1 first:mt-0"
                  style={{ fontSize: `${fontSizePx}px` }}
                  {...props}
                />
              ),
              h4: ({ node, ...props }) => (
                <h4
                  className="font-semibold text-foreground/90 mt-2 mb-1 first:mt-0"
                  style={{ fontSize: `${fontSizePx}px` }}
                  {...props}
                />
              ),
              p: ({ node, ...props }) => (
                <p className="mb-2 leading-relaxed last:mb-0" {...props} />
              ),
              strong: ({ node, ...props }) => (
                <strong className="font-semibold text-foreground" {...props} />
              ),
              em: ({ node, ...props }) => (
                <em className="italic text-foreground/90" {...props} />
              ),
              del: ({ node, ...props }) => (
                <del className="line-through text-muted-foreground" {...props} />
              ),
              a: ({ node, ...props }) => (
                <a
                  className="text-sky-300 underline decoration-sky-300/50 break-all"
                  target="_blank"
                  rel="noreferrer"
                  {...props}
                />
              ),
              hr: () => <hr className="my-3 border-t border-border/60" />,
              blockquote: ({ node, ...props }) => (
                <blockquote
                  className="border-l-2 border-primary/50 pl-2.5 my-2 text-muted-foreground italic"
                  {...props}
                />
              ),
              ul: ({ node, ...props }) => (
                <ul
                  className="list-disc ml-4 mb-2 space-y-0.5 [&_ul]:list-[circle] [&_ul]:mt-1 [&_ul]:mb-0.5"
                  {...props}
                />
              ),
              ol: ({ node, ...props }) => (
                <ol
                  className="list-decimal ml-4 mb-2 space-y-0.5 [&_ol]:list-[lower-alpha] [&_ol]:mt-1 [&_ol]:mb-0.5"
                  {...props}
                />
              ),
              li: ({ node, ...props }) => (
                <li className="leading-relaxed [&>p]:mb-0.5" {...props} />
              ),
              table: ({ node, ...props }) => (
                <div className="overflow-x-auto my-2 rounded border border-border/50">
                  <table
                    className="min-w-full border-collapse"
                    style={{ fontSize: `${codeFontPx}px` }}
                    {...props}
                  />
                </div>
              ),
              thead: ({ node, ...props }) => (
                <thead className="bg-muted/60" {...props} />
              ),
              tbody: ({ node, ...props }) => <tbody {...props} />,
              tr: ({ node, ...props }) => (
                <tr className="border-b border-border/40 last:border-b-0" {...props} />
              ),
              th: ({ node, ...props }) => (
                <th
                  className="px-2.5 py-1.5 text-left font-semibold text-foreground border-r border-border/40 last:border-r-0"
                  {...props}
                />
              ),
              td: ({ node, ...props }) => (
                <td
                  className="px-2.5 py-1.5 border-r border-border/40 last:border-r-0"
                  {...props}
                />
              ),
              // react-markdown v10 removed `inline` from `code`; intercepting `pre`
              // reliably separates ALL fenced code blocks (even single-line, no language)
              // from inline backtick code spans.
              pre: ({ children }) => {
                const child: any = Array.isArray(children) ? children[0] : children;
                const className = child?.props?.className || "";
                const match = /language-([^\s]+)/.exec(className);
                const rawCode = String(child?.props?.children ?? "").replace(/\n$/, "");
                return (
                  <CodeBlock
                    language={normalizeLanguage(match ? match[1] : "")}
                    code={rawCode}
                  />
                );
              },
              code: ({ node, className, children, ...props }: any) => (
                <code
                  className="font-mono bg-muted/70 text-amber-200/95 px-1 py-0.5 rounded select-text break-words"
                  style={{ fontSize: `${codeFontPx}px` }}
                  {...props}
                >
                  {children}
                </code>
              ),
            }}
          >
            {normalizeMarkdown(effectiveContent)}
          </ReactMarkdown>
        </div>
      ) : null}
    </div>
  );
};
