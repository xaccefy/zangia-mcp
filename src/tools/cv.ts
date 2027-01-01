import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  ToolInputError,
  ZangiaApiError,
  ZangiaClient,
  expandHome,
  unwrapData,
} from "../zangia/client.js";
import { isRecord } from "../zangia/guards.js";
import {
  CV_SECTIONS,
  buildCvInitRequest,
  buildCvJsonRequest,
  buildTrainingFields,
  cvPercentOf,
  extractTrainingId,
  filterCvByLanguage,
  trainingFormData,
  type CvAction,
  type CvSection,
} from "../zangia/cv.js";
import { formatNumber, stringOrNull } from "../zangia/format.js";
import { DESTRUCTIVE, READ_ONLY, WRITE, handle } from "./shared.js";

const langIdSchema = z.union([z.literal(1), z.literal(2)]).describe("CV language: 1 = Mongolian, 2 = English.");

const MIME_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

interface UploadFile {
  data: Uint8Array;
  filename: string;
  type: string;
  size: number;
}

function readUploadFile(
  client: ZangiaClient,
  filePath: string,
  options: { allowedExtensions: string[]; maxBytes: number; label: string },
): UploadFile {
  const root = resolve(client.config.uploadDir);
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch {
    throw new ToolInputError("The configured upload directory could not be created. Check ZANGIA_UPLOAD_DIR.");
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    throw new ToolInputError("The configured upload directory is not accessible. Check ZANGIA_UPLOAD_DIR.");
  }

  const requested = expandHome(filePath.trim());
  const candidate = isAbsolute(requested) ? resolve(requested) : resolve(realRoot, requested);
  let linkStat;
  try {
    linkStat = lstatSync(candidate);
  } catch {
    throw new ToolInputError(
      `${options.label} file was not found in the allowed upload directory (ZANGIA_UPLOAD_DIR).`,
    );
  }
  if (linkStat.isSymbolicLink()) {
    throw new ToolInputError(`${options.label} file must not be a symlink.`);
  }
  if (!linkStat.isFile()) {
    throw new ToolInputError(`${options.label} path must be a regular file inside the allowed upload directory.`);
  }

  let realFile: string;
  try {
    realFile = realpathSync(candidate);
  } catch {
    throw new ToolInputError(`${options.label} file is not accessible.`);
  }
  const rel = relative(realRoot, realFile);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new ToolInputError(
      `${options.label} file must be inside the allowed upload directory (set ZANGIA_UPLOAD_DIR).`,
    );
  }
  if (linkStat.size === 0) throw new ToolInputError(`${options.label} file is empty.`);
  if (linkStat.size > options.maxBytes) {
    throw new ToolInputError(
      `${options.label} file is too large (${linkStat.size} bytes); maximum is ${options.maxBytes} bytes.`,
    );
  }
  const extension = extname(realFile).toLowerCase();
  if (!options.allowedExtensions.includes(extension)) {
    throw new ToolInputError(
      `${options.label} file must have one of these extensions: ${options.allowedExtensions.join(", ")}.`,
    );
  }
  const mime = MIME_TYPES[extension];
  if (!mime) throw new ToolInputError(`Unsupported ${options.label} file extension: ${extension}`);
  return {
    data: new Uint8Array(readFileSync(realFile)),
    filename: basename(realFile),
    type: mime,
    size: linkStat.size,
  };
}

function appendFile(form: FormData, field: string, file: UploadFile): void {
  form.append(field, new Blob([file.data], { type: file.type }), file.filename);
}

function extractStored(payload: unknown): string {
  const root = isRecord(payload) ? payload : {};
  const data = isRecord(root.data) ? root.data : {};
  const files = Array.isArray(root.files) ? root.files : Array.isArray(data.files) ? data.files : [];
  const first = files[0];
  if (isRecord(first) && typeof first.stored === "string" && first.stored.trim()) return first.stored;
  if (typeof root.stored === "string" && root.stored.trim()) return root.stored;
  if (typeof data.stored === "string" && data.stored.trim()) return data.stored;
  throw new ToolInputError("Zangia's upload endpoint did not return a stored file key.");
}

function localizedCvText(value: unknown, langId: 1 | 2): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (!isRecord(value)) return undefined;
  const candidate = langId === 1 ? value.mn ?? value.name_mn : value.en ?? value.name_en;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : undefined;
}

function baseDefaultsFromCv(cv: Record<string, unknown>, langId: 1 | 2): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  const firstname = localizedCvText(cv.firstname, langId);
  const lastname = localizedCvText(cv.lastname, langId);
  if (firstname) defaults.firstname = firstname;
  if (lastname) defaults.lastname = lastname;
  if (typeof cv.birthdate === "string" && cv.birthdate) defaults.birthdate = cv.birthdate;
  if (cv.gender !== undefined && cv.gender !== null) defaults.gender = cv.gender;
  if (cv.registern !== undefined && cv.registern !== null) defaults.registern = cv.registern;
  if (Array.isArray(cv.dlicenses)) defaults.dlicenses = cv.dlicenses;
  else if (typeof cv.dlicenses === "string") defaults.dlicenses = cv.dlicenses.split(",").filter(Boolean);
  const married = cv.marriedStatus ?? cv.married_status;
  if (married !== undefined && married !== null) defaults.marriedStatus = married;
  if (Array.isArray(cv.disabilities)) defaults.disabilities = cv.disabilities;
  else if (typeof cv.disabilities === "string") defaults.disabilities = cv.disabilities.split(",").filter(Boolean).map(Number);
  return defaults;
}

function contactDefaultsFromCv(cv: Record<string, unknown>): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  for (const key of ["email", "phone1", "phone2", "facebook", "livedIn", "headline"]) {
    if (cv[key] !== undefined && cv[key] !== null) defaults[key] = cv[key];
  }
  return defaults;
}

async function currentCv(client: ZangiaClient): Promise<{ hasCv: boolean; cv: Record<string, unknown> | null }> {
  try {
    const raw = await client.request<unknown>("GET", "/user/cv/detail", { auth: "required" });
    const cv = unwrapData<unknown>(raw);
    if (!isRecord(cv) || Object.keys(cv).length === 0) return { hasCv: false, cv: null };
    // Zangia returns has:{mn:boolean,en:boolean}; both false means the account has no CV yet.
    if (isRecord(cv.has)) {
      const hasAny = cv.has.mn === true || cv.has.en === true;
      if (!hasAny) return { hasCv: false, cv: null };
    }
    return { hasCv: true, cv };
  } catch (error) {
    if (error instanceof ZangiaApiError && error.status === 404) return { hasCv: false, cv: null };
    throw error;
  }
}

export function registerCvTools(server: McpServer, client: ZangiaClient): void {
  server.registerTool(
    "zangia_get_cv",
    {
      title: "Get the signed-in user's Zangia CV",
      description:
        "Fetch the full CV of the signed-in account (profile fields, about, target positions, salary expectation, education, experience, skills, awards, attachments, exams, internships, training, cvPercent). Use langId=1 or 2 to keep only entries for that CV language; omit to see everything. Check cvPercent before applying: Zangia requires at least 60% in one language.",
      inputSchema: z.object({
        langId: langIdSchema.optional(),
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      handle(async () => {
        const { hasCv, cv } = await currentCv(client);
        if (!hasCv || !cv) {
          return {
            hasCv: false,
            cvPercent: { mn: null, en: null },
            cv: null,
            note: "No CV exists for this account yet. Create one with zangia_edit_cv action='init' langId=1, then add sections.",
          };
        }
        const percent = cvPercentOf(cv);
        const filtered = args.langId ? filterCvByLanguage(cv, args.langId) : cv;
        return {
          hasCv: true,
          langId: args.langId ?? null,
          cvPercent: percent,
          cvApplyReady: (percent.mn ?? 0) >= 60 || (percent.en ?? 0) >= 60,
          cv: filtered,
        };
      }),
  );

  server.registerTool(
    "zangia_edit_cv",
    {
      title: "Create or edit sections of the Zangia CV",
      description: [
        "Edit the signed-in user's Zangia CV. Actions: 'init' creates an empty CV for langId; 'create' adds a list item; 'update' edits a list item (needs id) or a single-value section; 'delete' removes a list item (needs id).",
        "Sections and data shapes:",
        "- base: update {firstname, lastname, birthdate:'YYYY-MM-DD', gender:0|1|2 (1 female, 2 male), registern?, dlicenses?:string[], marriedStatus?:0|1|2, disabilities?:number[]}",
        "- contact: update {email?, phone1?:8-digit number, phone2?, facebook?, livedIn?:locationId, headline?}",
        "- about: update {about} (max 1000 chars)",
        "- leader: update {isLeader:0|1}",
        "- salary: update {wantedSalary: salary option id from reference option='salary', timeType: worktime id}",
        "- status: update {status:1 active | 0 inactive}",
        "- target_position: update [{branchId, positionId}] or {positions:[...]} (max 5; ids from reference professions/options)",
        "- education: create/update {levelId, countryId, schoolId?, school, branchId?, professionId?, pro?, grade?, startYear, endYear|null, status:0|1 (1=ongoing)}; endYear required unless status=1",
        "- experience: create/update {branchId, proId?, position, company, companyId?, companyBranch?, duties?, startOn:'YYYY-MM-DD', endOn:'YYYY-MM-DD'|null, status:0|1 (1=current)}; endOn required unless status=1",
        "- award: create/update {awardName, yearOn}",
        "- attachment: create/update {catId (option='cv_attach'), title, url}",
        "- skill: create data = skill object or array [{skillGroup:1..6, skillId, rateId?, title?}] (one group per call); update {id, skillGroup, skillId, rateId}; delete {id}",
        "- exam: create/update {title, rate (score text), startDate:'YYYY-MM-DD'}",
        "- internship: create/update {tcenter, title, descr?, startDate, endDate:'YYYY-MM-DD'|null, companyId?} (endDate null = ongoing)",
        "- training: create/update {title, tcenter, descr?, startDate, endDate:'YYYY-MM-DD'|null} (endDate null = ongoing); optional certificatePath uploads a certificate PDF/image (max 5MB); removeCertificate:true removes it on update",
        "For list sections, update replaces the whole record: include the existing fields you want to keep. base and contact updates are merged with the current CV automatically when you omit fields. For training, id is required on update; for other list sections id is required on update/delete. Use zangia_reference_data to look up ids. The response is Zangia's updated CV payload.",
      ].join("\n"),
      inputSchema: z.object({
        action: z.enum(["init", "create", "update", "delete"]).describe("Operation to perform."),
        section: z.enum(CV_SECTIONS).optional().describe("CV section; required for create/update/delete, omitted for init."),
        langId: langIdSchema.default(1),
        id: z.number().int().positive().optional().describe("Item id for update/delete of list sections."),
        data: z.unknown().optional().describe("Section payload; see the tool description for the shape of each section."),
        certificatePath: z.string().trim().min(1).optional().describe("Path relative to ZANGIA_UPLOAD_DIR (or absolute inside it) to a training certificate (pdf/jpg/jpeg/png, max 5MB) for section='training'."),
        removeCertificate: z.boolean().optional().describe("For section='training' update: remove the existing certificate."),
      }),
      annotations: DESTRUCTIVE,
    },
    async (args) =>
      handle(async () => {
        const action = args.action as CvAction;
        if (action === "init") {
          const request = buildCvInitRequest(args.langId);
          const response = await client.request<unknown>("POST", request.path, { auth: "required", body: request.body });
          return { action: "init", langId: args.langId, result: unwrapData(response) ?? response };
        }

        if (!args.section) throw new ToolInputError(`section is required for action='${action}'.`);
        const section: CvSection = args.section;

        if (section === "training") {
          if (action === "delete") {
            const request = buildCvJsonRequest({ action: "delete", section, langId: args.langId, id: args.id, data: args.data });
            const response = await client.request<unknown>("POST", request.path, { auth: "required", body: request.body });
            return { action: "delete", section, id: args.id, result: unwrapData(response) ?? response };
          }
          if (action !== "create" && action !== "update") {
            throw new ToolInputError("Training supports create, update, and delete.");
          }
          if (args.certificatePath && args.removeCertificate) {
            throw new ToolInputError("Use either certificatePath or removeCertificate, not both.");
          }
          const fields = buildTrainingFields(action, args.langId, args.data, args.id, args.removeCertificate);
          if (!args.certificatePath) {
            const form = trainingFormData(fields);
            const response = await client.request<unknown>("POST", "/user/cv/training-certificate", {
              auth: "required",
              form,
            });
            return { action, section, langId: args.langId, result: unwrapData(response) ?? response };
          }

          const file = readUploadFile(client, args.certificatePath, {
            allowedExtensions: [".pdf", ".jpg", ".jpeg", ".png"],
            maxBytes: 5 * 1024 * 1024,
            label: "Training certificate",
          });

          let trainingId = fields.id;
          if (action === "create") {
            // Zangia creates the training first, then binds the uploaded certificate to its new id.
            const createResponse = await client.request<unknown>("POST", "/user/cv/training-certificate", {
              auth: "required",
              form: trainingFormData(fields),
            });
            trainingId = extractTrainingId(unwrapData(createResponse), fields.title);
          }
          if (trainingId === undefined) throw new ToolInputError("id is required to update a training certificate.");

          const uploadForm = new FormData();
          uploadForm.append("key", "certificate");
          uploadForm.append("id", String(trainingId));
          uploadForm.append("bind", "0");
          appendFile(uploadForm, "file", file);
          const uploadResponse = await client.request<unknown>("POST", "/upload", { auth: "required", form: uploadForm });
          const stored = extractStored(uploadResponse);

          const finalFields = { ...fields, id: trainingId };
          const finalResponse = await client.request<unknown>("POST", "/user/cv/training-certificate", {
            auth: "required",
            form: trainingFormData(finalFields, { attachFile: stored }),
          });
          return {
            action,
            section,
            langId: args.langId,
            trainingId,
            certificateUploaded: true,
            result: unwrapData(finalResponse) ?? finalResponse,
          };
        }

        let data = args.data;
        if (action === "update" && (section === "base" || section === "contact") && isRecord(data)) {
          // The web form always submits every field; merge with the current CV so partial agent updates do not wipe values.
          const current = await currentCv(client);
          if (current.hasCv && current.cv) {
            const defaults =
              section === "base"
                ? baseDefaultsFromCv(current.cv, args.langId)
                : contactDefaultsFromCv(current.cv);
            data = { ...defaults, ...data };
          }
        }

        const request = buildCvJsonRequest({
          action,
          section,
          langId: args.langId,
          id: args.id,
          data,
        });
        const response = await client.request<unknown>("POST", request.path, { auth: "required", body: request.body });
        return {
          action,
          section,
          langId: args.langId,
          id: args.id ?? null,
          result: unwrapData(response) ?? response,
        };
      }),
  );

  server.registerTool(
    "zangia_cv_upload_picture",
    {
      title: "Upload a CV profile picture",
      description:
        "Upload a local JPG/PNG/WEBP image (max 5MB) as the signed-in user's CV profile picture. Zangia stores the file and then updates the CV picture field.",
      inputSchema: z.object({
        filePath: z.string().trim().min(1).describe("Path relative to ZANGIA_UPLOAD_DIR (or absolute inside it) to the image file."),
      }),
      annotations: WRITE,
    },
    async ({ filePath }) =>
      handle(async () => {
        const file = readUploadFile(client, filePath, {
          allowedExtensions: [".jpg", ".jpeg", ".png", ".webp"],
          maxBytes: 5 * 1024 * 1024,
          label: "Profile picture",
        });
        const profileRaw = await client.request<unknown>("GET", "/user", { auth: "required" });
        const profile = unwrapData<Record<string, unknown>>(profileRaw);
        const rawId = isRecord(profile) ? profile.id ?? profile.userId : undefined;
        const userId = Number(rawId);
        if (!Number.isFinite(userId) || userId <= 0) {
          throw new ToolInputError("Could not determine the signed-in user's id from /user.");
        }
        const uploadForm = new FormData();
        uploadForm.append("key", "user");
        uploadForm.append("id", String(userId));
        appendFile(uploadForm, "file", file);
        const uploadResponse = await client.request<unknown>("POST", "/upload", { auth: "required", form: uploadForm });
        const stored = extractStored(uploadResponse);
        const updateResponse = await client.request<unknown>("POST", "/user/cv/update/picture", {
          auth: "required",
          body: { stored },
        });
        return {
          uploaded: true,
          stored,
          result: unwrapData(updateResponse) ?? updateResponse,
        };
      }),
  );

  server.registerTool(
    "zangia_cv_import",
    {
      title: "Import a PDF/DOC/DOCX into the Zangia CV with AI",
      description:
        "Upload a local PDF, DOC, or DOCX file (max 20MB) to Zangia's AI CV parser. Zangia reads the file and fills/updates the account's CV. Review the result with zangia_get_cv before applying. This can overwrite CV content.",
      inputSchema: z.object({
        filePath: z.string().trim().min(1).describe("Path relative to ZANGIA_UPLOAD_DIR (or absolute inside it) to the CV file (pdf, doc, or docx)."),
        langId: langIdSchema.default(1),
      }),
      annotations: DESTRUCTIVE,
    },
    async (args) =>
      handle(async () => {
        const file = readUploadFile(client, args.filePath, {
          allowedExtensions: [".pdf", ".doc", ".docx"],
          maxBytes: 20 * 1024 * 1024,
          label: "CV file",
        });
        const form = new FormData();
        appendFile(form, "files", file);
        form.append("lang_id", String(args.langId));
        const response = await client.request<unknown>("POST", "/cv/ai/upload", {
          auth: "required",
          form,
          timeoutMs: client.config.aiTimeoutMs,
        });
        return {
          imported: true,
          fileName: file.filename,
          langId: args.langId,
          result: unwrapData(response) ?? response,
          note: "Review the imported CV with zangia_get_cv and fix any missing sections before applying.",
        };
      }),
  );

  server.registerTool(
    "zangia_cv_ai",
    {
      title: "Use Zangia CV AI tools",
      description:
        "Check Zangia AI usage or generate AI content for the signed-in user's CV. 'generate_about' writes an About-me text, 'suggest' gives CV improvement critique, 'career' gives a career plan; these three consume Zangia AI quota and can take up to ~2.5 minutes. Histories are read-only. langId 1 = Mongolian, 2 = English.",
      inputSchema: z.object({
        action: z
          .enum(["usage", "generate_about", "suggest", "career", "suggest_history", "career_history", "history"])
          .default("usage"),
        langId: langIdSchema.default(1),
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(50).default(10),
      }),
      annotations: WRITE,
    },
    async (args) =>
      handle(async () => {
        if (args.action === "usage") {
          const response = await client.request<unknown>("GET", "/cv/ai/usage", { auth: "required" });
          return { action: "usage", usage: unwrapData(response) ?? response };
        }
        if (args.action === "generate_about") {
          const response = await client.request<unknown>("GET", "/cv/ai/about", {
            auth: "required",
            query: { lang: args.langId },
            timeoutMs: client.config.aiTimeoutMs,
          });
          const data = unwrapData(response);
          const aboutMe = typeof data === "string" ? data : isRecord(data) ? stringOrNull(data.about_me) : null;
          return { action: "generate_about", langId: args.langId, aboutMe, raw: data };
        }
        if (args.action === "suggest") {
          const response = await client.request<unknown>("GET", "/cv/ai/suggest", {
            auth: "required",
            query: { lang: args.langId },
            timeoutMs: client.config.aiTimeoutMs,
          });
          const data = unwrapData(response);
          const critique = typeof data === "string" ? data : isRecord(data) ? stringOrNull(data.critique) : null;
          return { action: "suggest", langId: args.langId, critique, raw: data };
        }
        if (args.action === "career") {
          const response = await client.request<unknown>("GET", "/cv/ai/career", {
            auth: "required",
            query: { lang: args.langId },
            timeoutMs: client.config.aiTimeoutMs,
          });
          return { action: "career", langId: args.langId, career: unwrapData(response) ?? response };
        }
        if (args.action === "suggest_history") {
          const response = await client.request<unknown>("GET", "/cv/ai/suggest-history", { auth: "required" });
          return { action: "suggest_history", history: unwrapData(response) ?? response };
        }
        if (args.action === "career_history") {
          const response = await client.request<unknown>("GET", "/cv/ai/career-history", { auth: "required" });
          return { action: "career_history", history: unwrapData(response) ?? response };
        }
        const response = await client.request<Record<string, unknown>>("GET", "/cv/ai/ai-history", {
          auth: "required",
          query: { page: args.page, limit: args.limit },
        });
        return {
          action: "history",
          page: formatNumber(response.page, args.page),
          limit: formatNumber(response.limit, args.limit),
          total: formatNumber(response.total, Array.isArray(response.data) ? response.data.length : 0),
          response,
        };
      }),
  );

  server.registerTool(
    "zangia_cv_visibility",
    {
      title: "Attach or hide a course/exam/test result on the CV",
      description:
        "Control whether a Zangia course, exam, or Testly test result is attached to (visible on) the signed-in user's CV. Use ids from the CV payload sections course/exam/testly.",
      inputSchema: z.object({
        kind: z.enum(["course", "exam", "testly"]).describe("Which CV item type to update."),
        id: z.number().int().positive().describe("Course, exam, or test id from the CV payload."),
        isVisible: z.boolean().describe("true attaches it to the CV; false hides it."),
      }),
      annotations: WRITE,
    },
    async (args) =>
      handle(async () => {
        const path =
          args.kind === "course"
            ? "/user/cv/visible-course"
            : args.kind === "exam"
              ? "/user/cv/visible-exam"
              : "/user/cv/visible-testly";
        const response = await client.request<unknown>("POST", path, {
          auth: "required",
          body: { id: args.id, isVisible: args.isVisible },
        });
        return { kind: args.kind, id: args.id, isVisible: args.isVisible, result: unwrapData(response) ?? response };
      }),
  );
}
