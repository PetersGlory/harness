function escapeValue(value) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function toCsv(columns, rows) {
  const header = columns.map((column) => column.label).join(",");
  const lines = rows.map((row) =>
    columns
      .map((column) =>
        escapeValue(typeof column.value === "function" ? column.value(row) : row[column.key])
      )
      .join(",")
  );
  return [header, ...lines].join("\r\n");
}

function sendCsv(res, filename, columns, rows) {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(toCsv(columns, rows));
}

module.exports = { toCsv, sendCsv };
