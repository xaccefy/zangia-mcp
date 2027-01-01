import { ToolInputError } from "./client.js";

export const CV_SECTIONS = [
  "base",
  "contact",
  "about",
  "leader",
  "education",
  "experience",
  "award",
  "attachment",
  "skill",
  "target_position",
  "salary",
  "status",
  "exam",
  "internship",
  "training",
] as const;

export type CvSection = (typeof CV_SECTIONS)[number];

export const CV_SINGLETON_SECTIONS: readonly CvSection[] = [
  "base",
  "contact",
  "about",
  "leader",
  "target_position",
  "salary",
  "status",
];

export const CV_LIST_SECTIONS: readonly CvSection[] = [
  "education",
  "experience",
  "award",
  "attachment",
  "skill",
  "exam",
  "internship",
  "training",
];

export const CV_DELETABLE_SECTIONS: readonly CvSection[] = [
  "education",
  "experience",
  "award",
  "attachment",
  "skill",
  "exam",
  "internship",
  "training",
];

export type CvAction = "init" | "create" | "update" | "delete";

export interface CvJsonRequest {
  method: "POST";
  path: string;
  body: unknown;
}

type JsonRecord = Record<string, unknown>;

function isObject(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordOf(value: unknown, label = "data"): JsonRecord {
  if (!isObject(value)) throw new ToolInputError(`${label} must be an object.`);
  return value;
}

function requiredString(record: JsonRecord, key: string, label = key): string {
  const value = record[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new ToolInputError(`${label} is required and must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(record: JsonRecord, key: string, fallback = ""): string {
  const value = record[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  throw new ToolInputError(`${key} must be a string.`);
}

function requiredInt(record: JsonRecord, key: string, options: { min?: number; label?: string } = {}): number {
  const label = options.label ?? key;
  const value = record[key];
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isInteger(numeric)) {
    throw new ToolInputError(`${label} is required and must be an integer.`);
  }
  if (options.min !== undefined && numeric < options.min) {
    throw new ToolInputError(`${label} must be at least ${options.min}.`);
  }
  return numeric;
}

function optionalInt(record: JsonRecord, key: string, fallback?: number): number | undefined {
  const value = record[key];
  if (value === undefined || value === null || value === "") return fallback;
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) throw new ToolInputError(`${key} must be a number.`);
  return Math.trunc(numeric);
}

function intList(value: unknown, key: string): number[] {
  if (value === undefined || value === null || value === "") return [];
  const list = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",").map((part) => part.trim()).filter(Boolean)
      : [value];
  return list.map((item) => {
    const numeric = typeof item === "number" ? item : Number(item);
    if (!Number.isFinite(numeric)) throw new ToolInputError(`${key} must contain only numbers.`);
    return Math.trunc(numeric);
  });
}

function stringList(value: unknown, key: string): string[] {
  if (value === undefined || value === null || value === "") return [];
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (typeof item !== "string") throw new ToolInputError(`${key} must contain only strings.`);
      return item.trim();
    }).filter(Boolean);
  }
  if (typeof value === "string") return value.split(",").map((part) => part.trim()).filter(Boolean);
  throw new ToolInputError(`${key} must be an array of strings.`);
}

function requireId(id: number | undefined): number {
  if (id === undefined || !Number.isInteger(id) || id <= 0) {
    throw new ToolInputError("id is required for this action and must be a positive integer.");
  }
  return id;
}

export function rateTypeForSkillGroup(group: number): "percent" | "options" | "none" {
  if (group === 3) return "percent";
  if ([2, 4, 5].includes(group)) return "options";
  return "none";
}

export function buildCvInitRequest(langId: 1 | 2): CvJsonRequest {
  return {
    method: "POST",
    path: "/user/cv/create/cv",
    body: { langId, data: { langId } },
  };
}

/**
 * Convert the agent-friendly CV edit input into the exact request shapes used by the
 * Zangia web app. The endpoint differs per section: list sections wrap create payloads
 * in `{langId, data}`, singleton sections post flat objects, and target_position posts
 * a bare array.
 */
export function buildCvJsonRequest(input: {
  action: Exclude<CvAction, "init">;
  section: CvSection;
  langId: 1 | 2;
  id?: number;
  data?: unknown;
}): CvJsonRequest {
  const { action, section, langId } = input;

  if (action === "delete") {
    if (!CV_DELETABLE_SECTIONS.includes(section)) {
      throw new ToolInputError(`Section '${section}' does not support delete.`);
    }
    const id = requireId(input.id);
    return { method: "POST", path: `/user/cv/delete/${section}`, body: { id } };
  }

  if (section === "training") {
    throw new ToolInputError(
      "Training records use the multipart training endpoint. Use the zangia_edit_cv tool's certificatePath handling (section='training').",
    );
  }

  if (action === "create") {
    if (!CV_LIST_SECTIONS.includes(section)) {
      if (CV_SINGLETON_SECTIONS.includes(section)) {
        throw new ToolInputError(
          `Section '${section}' is a single-value section; use action='update' instead of 'create'.`,
        );
      }
      throw new ToolInputError(`Section '${section}' does not support create.`);
    }
    const data = section === "skill" && Array.isArray(input.data) ? { items: input.data } : recordOf(input.data);
    const record = normalizeListSection(section, data, langId, undefined);
    if (section === "skill") {
      const items = record as unknown as JsonRecord[];
      const rateTypes = new Set(items.map((item) => rateTypeForSkillGroup(Number(item.skillGroup))));
      if (rateTypes.size > 1) {
        throw new ToolInputError(
          "Create skills one skill group at a time so the rate type (percent/options/none) is consistent.",
        );
      }
      return {
        method: "POST",
        path: "/user/cv/create/skill",
        // The live Zangia endpoint expects the skill object/array as the bare request body.
        body: items,
      };
    }
    return {
      method: "POST",
      path: `/user/cv/create/${section}`,
      body: { langId, data: record },
    };
  }

  // action === "update"
  const id = CV_LIST_SECTIONS.includes(section) ? requireId(input.id) : input.id;

  if (CV_LIST_SECTIONS.includes(section)) {
    const data = recordOf(input.data);
    const record = normalizeListSection(section, data, langId, id);
    return { method: "POST", path: `/user/cv/update/${section}`, body: record };
  }

  const body = normalizeSingletonSection(section, input.data, langId);
  return { method: "POST", path: `/user/cv/update/${section}`, body };
}

function normalizeSingletonSection(section: CvSection, rawData: unknown, langId: 1 | 2): unknown {
  if (section === "target_position") {
    const raw = Array.isArray(rawData)
      ? rawData
      : isObject(rawData) && Array.isArray(rawData.positions)
        ? rawData.positions
        : isObject(rawData) && Array.isArray(rawData.items)
          ? rawData.items
          : null;
    if (!raw) {
      throw new ToolInputError("target_position data must be an array of {branchId, positionId} or {positions: [...]}.");
    }
    if (raw.length > 5) throw new ToolInputError("A CV can list at most 5 target positions.");
    return raw.map((item, index) => {
      const entry = recordOf(item, `positions[${index}]`);
      return {
        branchId: requiredInt(entry, "branchId", { min: 1, label: `positions[${index}].branchId` }),
        positionId: requiredInt(entry, "positionId", { min: 1, label: `positions[${index}].positionId` }),
      };
    });
  }

  const data = recordOf(rawData);
  switch (section) {
    case "base":
      return {
        ...data,
        langId,
        firstname: requiredString(data, "firstname"),
        lastname: requiredString(data, "lastname"),
        birthdate: requiredString(data, "birthdate"),
        gender: optionalInt(data, "gender", 0),
        registern: optionalString(data, "registern", ""),
        dlicenses: stringList(data.dlicenses, "dlicenses"),
        marriedStatus: optionalInt(data, "marriedStatus", optionalInt(data, "married_status", 0) ?? 0),
        disabilities: intList(data.disabilities, "disabilities"),
      };
    case "contact": {
      const known = ["email", "phone1", "phone2", "facebook", "livedIn", "headline"];
      if (!known.some((key) => data[key] !== undefined)) {
        throw new ToolInputError(`contact data must include at least one of: ${known.join(", ")}.`);
      }
      const result: JsonRecord = { ...data, langId };
      if (data.email !== undefined) result.email = optionalString(data, "email", "");
      if (data.phone1 !== undefined) result.phone1 = optionalInt(data, "phone1");
      if (data.phone2 !== undefined) result.phone2 = optionalInt(data, "phone2");
      if (data.facebook !== undefined) result.facebook = optionalString(data, "facebook", "");
      if (data.livedIn !== undefined) result.livedIn = optionalInt(data, "livedIn");
      if (data.headline !== undefined) result.headline = optionalString(data, "headline", "");
      return result;
    }
    case "about": {
      const about = requiredString(data, "about");
      if (about.length > 1000) throw new ToolInputError("about must be 1000 characters or fewer.");
      return { ...data, about, langId };
    }
    case "leader": {
      const value = requiredInt(data, "isLeader");
      if (value !== 0 && value !== 1) throw new ToolInputError("isLeader must be 0 or 1.");
      return { isLeader: value };
    }
    case "salary":
      return {
        ...data,
        wantedSalary: requiredInt(data, "wantedSalary", { min: 1 }),
        timeType: requiredInt(data, "timeType", { min: 1 }),
      };
    case "status": {
      const status = requiredInt(data, "status");
      if (status !== 0 && status !== 1) throw new ToolInputError("status must be 0 (inactive) or 1 (active).");
      return { status };
    }
    default:
      throw new ToolInputError(`Unsupported CV section '${section}'.`);
  }
}

function normalizeListSection(
  section: CvSection,
  data: JsonRecord,
  langId: 1 | 2,
  id: number | undefined,
): JsonRecord | JsonRecord[] {
  const withId = (record: JsonRecord): JsonRecord => (id !== undefined ? { ...record, id } : record);

  switch (section) {
    case "education": {
      const status = (optionalInt(data, "status", 0) ?? 0) === 1 ? 1 : 0;
      const endYear = status === 1 ? null : optionalInt(data, "endYear");
      if (status === 0 && endYear === undefined) {
        throw new ToolInputError("education.endYear is required unless status is 1 (currently studying).");
      }
      return withId({
        ...data,
        langId,
        levelId: requiredInt(data, "levelId", { min: 1 }),
        countryId: requiredInt(data, "countryId", { min: 1 }),
        schoolId: optionalInt(data, "schoolId", 0) ?? 0,
        school: requiredString(data, "school"),
        branchId: optionalInt(data, "branchId", 0) ?? 0,
        professionId: optionalInt(data, "professionId", 0) ?? 0,
        pro: optionalString(data, "pro", ""),
        grade: optionalString(data, "grade", optionalString(data, "rate", "")),
        startYear: requiredInt(data, "startYear", { min: 1950 }),
        endYear,
        status,
      });
    }
    case "experience": {
      const status = (optionalInt(data, "status", 0) ?? 0) === 1 ? 1 : 0;
      const endOn = status === 1 ? null : optionalString(data, "endOn", "");
      if (status === 0 && !endOn) {
        throw new ToolInputError("experience.endOn is required unless status is 1 (currently working).");
      }
      return withId({
        ...data,
        langId,
        branchId: requiredInt(data, "branchId", { min: 1 }),
        proId: optionalInt(data, "proId", 0) ?? 0,
        position: requiredString(data, "position"),
        company: requiredString(data, "company"),
        companyId: optionalInt(data, "companyId", 0) ?? 0,
        companyBranch: optionalInt(data, "companyBranch", 0) ?? 0,
        duties: optionalString(data, "duties", ""),
        startOn: requiredString(data, "startOn"),
        endOn,
        status,
      });
    }
    case "award":
      return withId({
        ...data,
        langId,
        awardName: requiredString(data, "awardName"),
        yearOn: requiredInt(data, "yearOn", { min: 1900 }),
      });
    case "attachment":
      return withId({
        ...data,
        catId: requiredInt(data, "catId", { min: 1 }),
        title: requiredString(data, "title"),
        url: requiredString(data, "url"),
      });
    case "skill": {
      if (id !== undefined) {
        return {
          ...data,
          id,
          skillGroup: requiredInt(data, "skillGroup", { min: 1 }),
          skillId: requiredInt(data, "skillId", { min: 1, label: "skillId" }),
          rateId: optionalInt(data, "rateId", 0) ?? 0,
        };
      }
      const rawItems = Array.isArray(data.items)
        ? data.items
        : Array.isArray(data.skills)
          ? data.skills
          : Array.isArray(data.data)
            ? data.data
            : isObject(data.data)
              ? [data.data]
              : [data];
      if (!Array.isArray(rawItems) || rawItems.length === 0) {
        throw new ToolInputError(
          "skill create data must be a skill object or an array of skills ({skillGroup, skillId, rateId?, title?}).",
        );
      }
      return rawItems.map((item, index) => {
        const entry = recordOf(item, `skills[${index}]`);
        const skillIdValue = entry.skillId ?? entry.skillid;
        return {
          ...entry,
          skillGroup: requiredInt(entry, "skillGroup", { min: 1, label: `skills[${index}].skillGroup` }),
          skillId: requiredInt({ skillId: skillIdValue }, "skillId", {
            min: 1,
            label: `skills[${index}].skillId`,
          }),
          rateId: optionalInt(entry, "rateId", 0) ?? 0,
          title: optionalString(entry, "title", ""),
        };
      });
    }
    case "exam":
      return withId({
        ...data,
        langId,
        title: requiredString(data, "title"),
        rate: requiredString(data, "rate"),
        startDate: requiredString(data, "startDate"),
      });
    case "internship": {
      if (!("endDate" in data)) {
        throw new ToolInputError("internship.endDate is required; pass null when the internship is ongoing.");
      }
      const endDate = data.endDate === null ? null : optionalString(data, "endDate", "");
      return withId({
        ...data,
        langId,
        tcenter: requiredString(data, "tcenter"),
        title: requiredString(data, "title"),
        descr: optionalString(data, "descr", ""),
        startDate: requiredString(data, "startDate"),
        endDate: endDate === "" ? null : endDate,
        companyId: optionalInt(data, "companyId", 0) ?? 0,
      });
    }
    default:
      throw new ToolInputError(`Section '${section}' is not a list section.`);
  }
}

export interface TrainingFields {
  id?: number;
  langId: 1 | 2;
  title: string;
  tcenter: string;
  descr: string;
  startDate: string;
  endDate?: string;
  deleteCert?: boolean;
}

export function buildTrainingFields(
  action: "create" | "update",
  langId: 1 | 2,
  data: unknown,
  id?: number,
  removeCertificate?: boolean,
): TrainingFields {
  const record = recordOf(data);
  const fields: TrainingFields = {
    langId,
    title: requiredString(record, "title"),
    tcenter: requiredString(record, "tcenter"),
    descr: optionalString(record, "descr", ""),
    startDate: requiredString(record, "startDate"),
  };
  if (action === "update") fields.id = requireId(id);
  if (!("endDate" in record)) {
    throw new ToolInputError("training.endDate is required; pass null when the training is ongoing.");
  }
  if (record.endDate !== null && record.endDate !== "") {
    fields.endDate = optionalString(record, "endDate", "");
  }
  if (removeCertificate) fields.deleteCert = true;
  return fields;
}

export function trainingFormData(fields: TrainingFields, extras: { file?: { data: Uint8Array; filename: string; type: string }; attachFile?: string } = {}): FormData {
  const form = new FormData();
  if (fields.id !== undefined) form.append("id", String(fields.id));
  form.append("langId", String(fields.langId));
  form.append("type", "1");
  form.append("title", fields.title);
  form.append("tcenter", fields.tcenter);
  form.append("descr", fields.descr);
  form.append("startDate", fields.startDate);
  if (fields.endDate) form.append("endDate", fields.endDate);
  if (fields.deleteCert) form.append("deleteCert", "true");
  if (extras.file) {
    form.append("file", new Blob([extras.file.data], { type: extras.file.type }), extras.file.filename);
  }
  if (extras.attachFile) form.append("attachFile", extras.attachFile);
  return form;
}

/** Mirrors the web app's flow: create the training first, then upload the certificate bound to its id. */
export function extractTrainingId(cvData: unknown, title: string): number {
  const cv = isObject(cvData) ? cvData : {};
  const training = Array.isArray(cv.training) ? cv.training : [];
  const ids = training
    .filter((item): item is JsonRecord => isObject(item))
    .filter((item) => optionalString(item, "title", "") === title && !item.attachFile)
    .map((item) => Number(item.id))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (ids.length === 0) {
    throw new ToolInputError(
      `Training '${title}' was saved, but its new id could not be found in the CV response, so the certificate was not uploaded.`,
    );
  }
  return Math.max(...ids);
}

export function cvPercentOf(cvData: unknown): { mn: number | null; en: number | null } {
  const cv = isObject(cvData) ? cvData : {};
  const percent = isObject(cv.cvPercent) ? cv.cvPercent : {};
  const mn = Number(percent.mn);
  const en = Number(percent.en);
  return {
    mn: Number.isFinite(mn) ? mn : null,
    en: Number.isFinite(en) ? en : null,
  };
}

export function cvIsApplyReady(percent: { mn: number | null; en: number | null }): boolean {
  return (percent.mn ?? 0) >= 60 || (percent.en ?? 0) >= 60;
}

export interface CvSkill {
  id: number | null;
  name: string;
}

/** Extract skill ids/names from the various shapes the CV endpoint may return. */
export function extractCvSkills(cvData: unknown, langId: 1 | 2 = 1): CvSkill[] {
  const cv = isObject(cvData) ? cvData : {};
  const skills = Array.isArray(cv.skills) ? cv.skills : [];
  const result: CvSkill[] = [];
  for (const item of skills) {
    if (!isObject(item)) continue;
    const nestedSkill = isObject(item.skill) ? item.skill : {};
    const rawId = item.skillId ?? item.skillid ?? nestedSkill.id ?? item.id;
    const numericId = Number(rawId);
    const nameCandidates = [
      item.name,
      item.title,
      nestedSkill.name,
      nestedSkill.title,
      langId === 1 ? item.name_mn : item.name_en,
      langId === 1 ? nestedSkill.name_mn : nestedSkill.name_en,
    ];
    let name = "";
    for (const candidate of nameCandidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        name = candidate.trim();
        break;
      }
      if (isObject(candidate)) {
        const localized = langId === 1 ? candidate.mn ?? candidate.name_mn : candidate.en ?? candidate.name_en;
        if (typeof localized === "string" && localized.trim()) {
          name = localized.trim();
          break;
        }
      }
    }
    result.push({ id: Number.isFinite(numericId) && numericId > 0 ? numericId : null, name });
  }
  return result;
}

/** Remove entries that explicitly belong to the other CV language, leaving shared fields intact. */
export function filterCvByLanguage(cvData: unknown, langId: 1 | 2): unknown {
  if (!isObject(cvData)) return cvData;
  const filtered: JsonRecord = {};
  for (const [key, value] of Object.entries(cvData)) {
    if (Array.isArray(value)) {
      const entries = value.filter((item) => !isObject(item) || item.langId === undefined || Number(item.langId) === langId);
      filtered[key] = entries;
    } else {
      filtered[key] = value;
    }
  }
  return filtered;
}
