export type ExportColumn<T> = { id: string; value: (row: T) => unknown };

function csvCell(value: unknown): string {
  if (value == null) return "";
  const text = value instanceof Date ? value.toISOString() : typeof value === "object" ? JSON.stringify(value) : String(value);
  const numericCell = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text);
  const spreadsheetFormula = /^[\s\p{Cc}\p{Cf}]*[=+\-@]/u.test(text);
  const safe = spreadsheetFormula && !numericCell ? `'${text}` : text;
  return /[",\n\r]/u.test(safe) ? `"${safe.replace(/"/gu, '""')}"` : safe;
}

// Keep the public Food export aligned with the UI library's `lib/export.ts` serializer.
export function toCSV<T>(rows: T[], columns: ExportColumn<T>[]): string {
  const head = columns.map((column) => csvCell(column.id)).join(",");
  const body = rows.map((row) => columns.map((column) => csvCell(column.value(row))).join(","));
  return [head, ...body].join("\r\n") + "\r\n";
}

export function toJSON<T>(rows: T[], columns: ExportColumn<T>[], meta: Record<string, unknown>): string {
  const exportedRows = rows.map((row) => Object.fromEntries(
    columns.map((column) => [column.id, column.value(row) ?? null]),
  ));
  return `${JSON.stringify({ meta, rows: exportedRows }, null, 2)}\n`;
}
