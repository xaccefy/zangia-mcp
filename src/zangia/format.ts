import { SITE_ORIGIN } from "./client.js";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  bull: "•",
  middot: "·",
};

export function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeCodePoint(Number.parseInt(dec, 10)))
    .replace(/&([a-z][a-z0-9]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

const MAX_HTML_LENGTH = 200_000;

/** Linear-time removal of script/style blocks; unclosed blocks are dropped to the end. */
function stripScriptAndStyle(html: string): string {
  const chunks: string[] = [];
  const openTag = /<\s*(script|style)\b[^>]*>/gi;
  let position = 0;
  while (position < html.length) {
    openTag.lastIndex = position;
    const open = openTag.exec(html);
    if (!open) {
      chunks.push(html.slice(position));
      break;
    }
    chunks.push(html.slice(position, open.index));
    const closeTag =
      open[1]?.toLowerCase() === "style" ? /<\s*\/\s*style\s*>/gi : /<\s*\/\s*script\s*>/gi;
    closeTag.lastIndex = open.index + open[0].length;
    const close = closeTag.exec(html);
    if (!close) break;
    position = close.index + close[0].length;
  }
  return chunks.join("");
}

/**
 * Convert Zangia's rich-text job/company HTML into readable plain text while preserving
 * paragraph and list boundaries. Entities are decoded before tag stripping so encoded
 * markup cannot survive as live HTML.
 */
export function htmlToText(html: unknown): string {
  if (typeof html !== "string" || !html.trim()) return "";
  let text = html.length > MAX_HTML_LENGTH ? html.slice(0, MAX_HTML_LENGTH) : html;
  text = decodeEntities(text);
  text = stripScriptAndStyle(text);
  text = text.replace(/<\s*br\s*\/?>/gi, "\n");
  text = text.replace(/<\s*li[^>]*>/gi, "\n- ");
  text = text.replace(/<\s*\/\s*li\s*>/gi, "");
  text = text.replace(/<\s*\/\s*(ul|ol)\s*>/gi, "\n\n");
  text = text.replace(/<\s*(ul|ol)[^>]*>/gi, "\n");
  text = text.replace(/<\s*\/\s*(p|div|h[1-6]|tr|section|article|blockquote)\s*>/gi, "\n\n");
  text = text.replace(/<\s*(p|div|h[1-6]|tr|section|article|blockquote)[^>]*>/gi, "\n");
  text = text.replace(/<\s*\/\s*(td|th)\s*>/gi, " | ");
  text = text.replace(/<[^>]+>/g, " ");
  text = text.replace(/\r\n?/g, "\n");
  text = text.replace(/[ \t\f\v]+/g, " ");
  text = text
    .split("\n")
    .map((line) => line.replace(/^[ \t]+|[ \t]+$/g, ""))
    .join("\n");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

export function toIsoTime(value: unknown): string | null {
  const numeric = typeof value === "number" ? value : Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    const ms = numeric > 1e12 ? numeric : numeric * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

export function numberOrNull(value: unknown): number | null {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

export function stringOrNull(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export function booleanOrFalse(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

export function jobUrl(code: unknown): string | null {
  const value = stringOrNull(code);
  return value ? `${SITE_ORIGIN}/job/${encodeURIComponent(value)}` : null;
}

export function localizedName(value: unknown, langId: 1 | 2 = 1): string | null {
  if (typeof value === "string") return stringOrNull(value);
  if (typeof value === "number") return String(value);
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const candidates =
    langId === 1
      ? [record.name_mn, record.title_mn, record.mn, record.name, record.name_en, record.title_en, record.en]
      : [record.name_en, record.title_en, record.en, record.name, record.name_mn, record.title_mn, record.mn];
  for (const candidate of candidates) {
    const text = stringOrNull(candidate);
    if (text) return text;
  }
  return null;
}

export interface CompactJob {
  id: string | null;
  code: string | null;
  title: string | null;
  company: { id: string | null; name: string | null; alias: string | null } | null;
  salary: string | null;
  salaryMin: number | null;
  salaryMax: number | null;
  location: string | null;
  level: number | null;
  isEnglish: boolean;
  isFeatured: boolean;
  cvCount: number | null;
  postedAt: string | null;
  url: string | null;
}

export function compactJob(raw: unknown): CompactJob {
  const job = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const salary = (job.salary && typeof job.salary === "object" ? job.salary : {}) as Record<string, unknown>;
  const company = (job.company && typeof job.company === "object" ? job.company : {}) as Record<string, unknown>;
  const code = stringOrNull(job.code);

  return {
    id: stringOrNull(job.id),
    code,
    title: stringOrNull(job.title),
    company:
      Object.keys(company).length > 0
        ? {
            id: stringOrNull(company.id),
            name: stringOrNull(company.name),
            alias: stringOrNull(company.alias),
          }
        : null,
    salary: stringOrNull(salary.phrase),
    salaryMin: numberOrNull(salary.min),
    salaryMax: numberOrNull(salary.max),
    location: stringOrNull(job.location),
    level: numberOrNull(job.mlevel ?? job.jobLevel),
    isEnglish: booleanOrFalse(job.isEnglish),
    isFeatured: Boolean(job.isFeatured && Number(job.isFeatured) !== 0),
    cvCount: numberOrNull(job.cvCnt),
    postedAt: toIsoTime(job.sortTime ?? job.time),
    url: jobUrl(code),
  };
}

export function compactJobs(raw: unknown): CompactJob[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).data)
      ? ((raw as Record<string, unknown>).data as unknown[])
      : [];
  return list.map(compactJob);
}

export function compactCompany(raw: unknown): Record<string, unknown> {
  const company = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    id: stringOrNull(company.id),
    name: stringOrNull(company.name),
    nameIn: stringOrNull(company.nameIn),
    alias: stringOrNull(company.alias),
    branch: typeof company.branch === "string" ? company.branch : localizedName(company.branch),
    logo: stringOrNull(company.logo),
    followerCount: numberOrNull(company.followerCount),
    jobCount: numberOrNull(company.jobCount),
    membership: stringOrNull(company.membership),
    mlevel: numberOrNull(company.mlevel),
  };
}

export function formatNumber(value: unknown, fallback = 0): number {
  const numeric = numberOrNull(value);
  return numeric === null ? fallback : numeric;
}
