import { MAX_TEXT_LENGTH } from "./contracts.js";
import { ConnectionError } from "./errors.js";

export type ExportColumn<T> = { id: string; value: (row: T) => unknown };

function csvCell(value: unknown): string {
  if (value == null) return "";
  const text = value instanceof Date ? value.toISOString() : typeof value === "object" ? JSON.stringify(value) : String(value);
  const numericCell = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text);
  const spreadsheetFormula = /^[\s\p{Cc}\p{Cf}]*[=+\-@]/u.test(text);
  const safe = spreadsheetFormula && !numericCell ? `'${text}` : text;
  return /[",\n\r]/u.test(safe) ? `"${safe.replace(/"/gu, '""')}"` : safe;
}

// Keep public data exports aligned with the UI library's `lib/export.ts` serializer.
export function toCSV<T>(rows: T[], columns: ExportColumn<T>[]): string {
  const head = columns.map((column) => csvCell(column.id)).join(",");
  const body = rows.map((row) => columns.map((column) => csvCell(column.value(row))).join(","));
  return [head, ...body].join("\r\n") + "\r\n";
}

export function toJSON<T>(rows: T[], columns: ExportColumn<T>[], meta: Record<string, unknown>, space = 2): string {
  const exportedRows = rows.map((row) => Object.fromEntries(
    columns.map((column) => [column.id, column.value(row) ?? null]),
  ));
  return `${JSON.stringify({ meta, rows: exportedRows }, null, space)}\n`;
}


export function renderTabularPage<T>(
  rows: T[], columns: ExportColumn<T>[], format: "csv" | "json", meta: Record<string, unknown>,
): { content: string; rowCount: number } {
  let rowCount = rows.length;
  for (;;) {
    const page = rows.slice(0, rowCount);
    const content = format === "csv" ? toCSV(page, columns) : toJSON(page, columns, { ...meta, rowCount });
    if (content.length <= MAX_TEXT_LENGTH) return { content, rowCount };
    if (rowCount <= 1) {
      if (format === "json") {
        const compact = toJSON(page, columns, { ...meta, rowCount }, 0);
        if (compact.length <= MAX_TEXT_LENGTH) return { content: compact, rowCount };
      }
      throw new ConnectionError("invalid_upstream_response", "A single export record exceeds the tool text bound.");
    }
    rowCount = Math.ceil(rowCount / 2);
  }
}
