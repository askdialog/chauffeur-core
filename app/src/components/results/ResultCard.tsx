// A result an extension handed to a chat (docs/adr/extension-pages.md), as the thread and the
// composer show it.

import { ArrowUpRight, ChevronRight, Database } from "lucide-react";
import { useState } from "react";
import { type ResultCard, rowsLeft } from "@/lib/resultCard";
import { Badge, cx } from "../ui";

const SHOWN_ROWS = 3;

const EDGE: Record<ResultCard["tone"], string> = {
  danger: "border-danger/50 border-l-danger",
  attention: "border-attention/50 border-l-attention",
  success: "border-success/50 border-l-success",
  neutral: "border-line-strong",
};

/** Its first rows, and on demand the query they come from; `onOpen` null where nothing can show the rest. */
export function ResultCardView({ card, onOpen }: { card: ResultCard; onOpen: (() => void) | null }) {
  const [query, setQuery] = useState(false);
  const rows = card.rows.slice(0, SHOWN_ROWS);
  const numeric = card.columns.map((_, column) => card.rows.every((row) => row[column] === null || /^-?\d+(\.\d+)?$/.test(row[column] ?? "")));
  const cell = (column: number) => cx("max-w-[240px] truncate px-3 py-1.5", numeric[column] ? "text-right tabular-nums" : "text-left");
  return (
    <section
      aria-label={card.title}
      className={cx("w-[480px] max-w-full overflow-hidden rounded-xl border border-l-[3px] bg-panel text-[12.5px]", EDGE[card.tone])}
      data-testid="result-card"
    >
      <div className="flex items-center gap-2 px-3 pt-2.5">
        <Database size={14} className="shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate font-medium text-fg" title={card.title}>
          {card.title}
        </span>
        <Badge tone={card.tone}>{card.environment}</Badge>
        <span className="max-w-[120px] shrink-0 truncate text-muted" title={card.source}>
          {card.source}
        </span>
      </div>
      <button type="button" aria-expanded={query} onClick={() => setQuery(!query)} className="mx-2 my-1 flex h-6 items-center gap-1.5 rounded-md px-1 text-[12px] text-muted hover:text-fg">
        <ChevronRight size={12} className={cx("transition-transform", query && "rotate-90")} /> {query ? "Hide the query" : "See the query"}
      </button>
      {query && <pre className="selectable max-h-48 overflow-auto border-t border-line bg-bg px-3 py-2 font-mono text-[11.5px] whitespace-pre-wrap text-fg">{card.query}</pre>}
      {rows.length > 0 && (
        <div className="overflow-x-auto border-t border-line">
          <table className="selectable w-full border-collapse">
            <thead>
              <tr className="font-mono text-[11.5px] text-muted">
                {card.columns.map((column, index) => (
                  <th key={index} scope="col" className={cx(cell(index), "font-normal")}>{column}</th>
                ))}
              </tr>
            </thead>
            <tbody className="text-fg">
              {rows.map((row, index) => (
                <tr key={index} className="border-t border-line">
                  {card.columns.map((_, column) => (
                    <td key={column} className={cell(column)}>
                      {row[column] ?? <span className="text-faint">NULL</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex min-h-9 items-center gap-2 border-t border-line px-3 text-[12px] text-muted">
        <span className="min-w-0 flex-1">{rowsLeft(card, rows.length)}</span>
        {onOpen && (
          <button type="button" onClick={onOpen} title="Open this result where it comes from" className="flex h-6 items-center gap-1 rounded-md px-1 font-medium text-accent hover:underline" data-testid="open-result">
            Open <ArrowUpRight size={12} />
          </button>
        )}
      </div>
    </section>
  );
}
