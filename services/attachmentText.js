const path = require("path");
const ExcelJS = require("exceljs");
const mammoth = require("mammoth");
const JSZip = require("jszip");
const { XMLParser } = require("fast-xml-parser");

const TEXT_MIME_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/x-markdown",
  "text/csv",
  "application/json",
  "text/json",
  "text/html",
  "text/xml",
  "application/xml",
  "application/javascript",
  "text/javascript",
]);
const TEXT_EXTENSIONS = new Set([
  "txt",
  "text",
  "md",
  "markdown",
  "csv",
  "tsv",
  "json",
  "log",
  "yaml",
  "yml",
  "xml",
  "html",
  "htm",
  "js",
  "ts",
  "css",
]);
const IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/bmp",
]);
const AUDIO_MIMES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/mp4",
  "audio/ogg",
  "audio/webm",
  "audio/aac",
  "audio/flac",
]);
const OFFICE_MIMES = new Set([
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/pdf",
]);
const SUPPORTED_UPLOAD_MIMES = new Set([
  ...TEXT_MIME_TYPES,
  ...IMAGE_MIMES,
  ...AUDIO_MIMES,
  ...OFFICE_MIMES,
]);
const EXTENSION_MIME = {
  txt: "text/plain",
  text: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  tsv: "text/csv",
  json: "application/json",
  log: "text/plain",
  yaml: "application/json",
  yml: "application/json",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  js: "application/javascript",
  ts: "text/plain",
  css: "text/plain",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  webm: "audio/webm",
  aac: "audio/aac",
  flac: "audio/flac",
};

function extensionOf(name) {
  return path.extname(String(name || "")).replace(/^\./, "").toLowerCase();
}

function normalizeMime(mime, name) {
  const raw = typeof mime === "string" ? mime.trim().toLowerCase().split(";")[0] : "";
  if (raw && raw !== "application/octet-stream") return raw;
  return EXTENSION_MIME[extensionOf(name)] || raw || "";
}

function isSupportedUploadMime(mime, name) {
  const normalized = normalizeMime(mime, name);
  return SUPPORTED_UPLOAD_MIMES.has(normalized);
}

function classify(name, mime) {
  const normalized = normalizeMime(mime, name);
  const ext = extensionOf(name);
  if (IMAGE_MIMES.has(normalized) || normalized.startsWith("image/")) return { kind: "image", mime: normalized };
  if (AUDIO_MIMES.has(normalized) || normalized.startsWith("audio/")) return { kind: "audio", mime: normalized };
  if (normalized === "application/pdf" || ext === "pdf") return { kind: "pdf", mime: normalized };
  if (
    normalized === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    ext === "docx"
  ) {
    return { kind: "docx", mime: normalized };
  }
  if (
    normalized === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    ext === "xlsx"
  ) {
    return { kind: "xlsx", mime: normalized };
  }
  if (
    normalized === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    ext === "pptx"
  ) {
    return { kind: "pptx", mime: normalized };
  }
  if (TEXT_MIME_TYPES.has(normalized) || TEXT_EXTENSIONS.has(ext) || normalized.startsWith("text/")) {
    return { kind: "text", mime: normalized };
  }
  return { kind: "unsupported", mime: normalized };
}

function normalizeExtractedText(text) {
  return String(text || "")
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function extractDocx(buffer) {
  const result = await mammoth.extractRawText({ buffer: Buffer.from(buffer) });
  return result.value || "";
}

async function extractXlsx(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(buffer));
  const lines = [];
  workbook.eachSheet((sheet) => {
    lines.push(`## Sheet: ${sheet.name}`);
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const cells = [];
      row.eachCell({ includeEmpty: true }, (cell) => {
        let value = cell.text;
        if (value === undefined || value === null) value = "";
        cells.push(String(value).replace(/\t/g, " ").replace(/\r?\n/g, " "));
      });
      lines.push(cells.join("\t").replace(/\t+$/, ""));
    });
    lines.push("");
  });
  return lines.join("\n");
}

async function extractPdf(buffer) {
  const { PDFParse } = require("pdf-parse");
  const parser = new PDFParse({ data: Buffer.from(buffer) });
  try {
    const result = await parser.getText();
    return result?.text || "";
  } finally {
    await parser.destroy().catch(() => {});
  }
}

function collectSlideText(node, output) {
  if (node === null || node === undefined) return;
  if (typeof node === "string" || typeof node === "number") {
    output.push(String(node));
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectSlideText(item, output);
    return;
  }
  if (typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    const local = key.includes(":") ? key.split(":").pop() : key;
    if (local === "t") {
      if (typeof value === "string" || typeof value === "number") output.push(String(value));
      else if (value && typeof value === "object") collectSlideText(value, output);
      else collectSlideText(value, output);
    } else if (local === "br") {
      output.push("\n");
    } else if (local === "p" || local === "tr") {
      collectSlideText(value, output);
      output.push("\n");
    } else {
      collectSlideText(value, output);
    }
  }
}

async function extractPptx(buffer) {
  const zip = await JSZip.loadAsync(Buffer.from(buffer));
  const slides = Object.keys(zip.files)
    .map((name) => ({ name, match: /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name) }))
    .filter((item) => item.match)
    .sort((a, b) => Number(a.match[1]) - Number(b.match[1]));
  const parser = new XMLParser({
    ignoreAttributes: true,
    parseTagValue: false,
    trimValues: true,
  });
  const chunks = [];
  for (const slide of slides) {
    const xml = await zip.files[slide.name].async("string");
    const parsed = parser.parse(xml);
    const output = [];
    collectSlideText(parsed, output);
    chunks.push(`## Slide ${Number(slide.match[1])}\n${output.join("").trim()}`);
  }
  return chunks.join("\n\n");
}

async function extractAttachmentText({ name, mime, buffer }) {
  const info = classify(name, mime);
  if (info.kind === "image") {
    return {
      readable: false,
      kind: "image",
      notice: `"${name}" is an image (${info.mime || "image"}); image attachments cannot be read yet.`,
    };
  }
  if (info.kind === "audio") {
    return {
      readable: false,
      kind: "audio",
      notice: `"${name}" is an audio file (${info.mime || "audio"}); audio attachments cannot be read yet.`,
    };
  }
  if (info.kind === "unsupported") {
    return {
      readable: false,
      kind: "unsupported",
      notice: `"${name}" (${info.mime || "unknown type"}) cannot be read yet.`,
    };
  }

  try {
    let text = "";
    if (info.kind === "text") {
      text = Buffer.from(buffer).toString("utf8").replace(/^\uFEFF/, "");
    } else if (info.kind === "docx") {
      text = await extractDocx(buffer);
    } else if (info.kind === "xlsx") {
      text = await extractXlsx(buffer);
    } else if (info.kind === "pdf") {
      text = await extractPdf(buffer);
    } else if (info.kind === "pptx") {
      text = await extractPptx(buffer);
    } else {
      return {
        readable: false,
        kind: info.kind,
        notice: `"${name}" (${info.mime || "unknown type"}) cannot be read yet.`,
      };
    }
    const cleaned = normalizeExtractedText(text);
    if (!cleaned) {
      return {
        readable: false,
        kind: info.kind,
        notice: `"${name}" did not contain readable text.`,
      };
    }
    return { readable: true, kind: info.kind, text: cleaned };
  } catch (err) {
    return {
      readable: false,
      kind: info.kind,
      notice: `Could not read "${name}"; the file may be corrupted or use an unsupported format.`,
      error: err,
    };
  }
}

function defaultPromptBudget() {
  const configured = Number(process.env.ATTACHMENT_PROMPT_MAX_CHARS);
  if (Number.isFinite(configured) && configured > 0) return Math.floor(configured);
  const contextValue = process.env.DSH_ENABLED === "true"
    ? process.env.ASSISTANT_DSH_CONTEXT_WINDOW || process.env.OLLAMA_NUM_CTX
    : process.env.OLLAMA_NUM_CTX;
  const numCtx = Number(contextValue) || 4096;
  return Math.max(2000, Math.floor(numCtx * 2));
}

async function buildAttachmentPrompt(attachments, { maxChars = defaultPromptBudget() } = {}) {
  const notices = [];
  const sections = [];
  let remaining = Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : defaultPromptBudget();

  for (const attachment of attachments || []) {
    const name = attachment.name || "attachment";
    const mime = normalizeMime(attachment.mime, name);
    const buffer = attachment.data;
    if (!buffer || !Buffer.isBuffer(buffer)) {
      notices.push(`"${name}" could not be loaded.`);
      continue;
    }
    const result = await extractAttachmentText({ name, mime, buffer });
    if (!result.readable) {
      if (result.notice) notices.push(result.notice);
      continue;
    }
    let text = result.text;
    if (remaining <= 0) {
      notices.push(`"${name}" was skipped because the attachment context limit was reached.`);
      continue;
    }
    if (text.length > remaining) {
      text = text.slice(0, remaining).trimEnd();
      remaining = 0;
      notices.push(`Text from "${name}" was truncated to fit the model context window.`);
    } else {
      remaining -= text.length;
    }
    sections.push(
      `<<<ATTACHMENT name: ${name} | mime: ${mime || result.kind}>>>\n${text}\n<<<END ATTACHMENT>>>`
    );
  }

  return {
    promptSection: sections.length
      ? `Attached files (extracted text):\n${sections.join("\n\n")}`
      : "",
    notices,
    noticePrefix: notices.length ? `${notices.map((note) => `Note: ${note}`).join("\n")}\n\n` : "",
  };
}

module.exports = {
  ATTACHMENT_MIME_TYPES: SUPPORTED_UPLOAD_MIMES,
  normalizeMime,
  isSupportedUploadMime,
  classify,
  extractAttachmentText,
  buildAttachmentPrompt,
};
