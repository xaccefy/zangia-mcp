import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { ToolInputError, ZangiaApiError, ZangiaClient, unwrapData } from "../zangia/client.js";
import { isRecord } from "../zangia/guards.js";
import { cvIsApplyReady, cvPercentOf, extractCvSkills, type CvSkill } from "../zangia/cv.js";
import { compactJobs, formatNumber, numberOrNull, stringOrNull } from "../zangia/format.js";
import { READ_ONLY, WRITE, WRITE_IDEMPOTENT, handle, sanitizeMessage } from "./shared.js";

const jobCodeSchema = z.string().trim().min(1).max(64).describe("Job code from search results or https://www.zangia.mn/job/<code>.");
const langIdSchema = z.union([z.literal(1), z.literal(2)]).describe("CV language: 1 = Mongolian, 2 = English.");

async function fetchJob(client: ZangiaClient, jobCode: string): Promise<Record<string, unknown>> {
  const raw = await client.request<Record<string, unknown>>("GET", `/job/public/detail/${encodeURIComponent(jobCode)}`, {
    query: { trackView: "0" },
    auth: "optional",
  });
  const job = unwrapData<Record<string, unknown>>(raw);
  if (!isRecord(job)) throw new ToolInputError(`Job '${jobCode}' was not found.`);
  return job;
}

interface CvState {
  hasCv: boolean;
  cv: Record<string, unknown>;
}

async function fetchCvState(client: ZangiaClient): Promise<CvState> {
  try {
    const raw = await client.request<unknown>("GET", "/user/cv/detail", { auth: "required" });
    const cv = unwrapData<unknown>(raw);
    if (!isRecord(cv)) return { hasCv: false, cv: {} };
    if (isRecord(cv.has) && cv.has.mn !== true && cv.has.en !== true) return { hasCv: false, cv };
    return { hasCv: true, cv };
  } catch (error) {
    if (error instanceof ZangiaApiError && error.status === 404) return { hasCv: false, cv: {} };
    throw error;
  }
}

function normalizeName(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

interface JobSkill {
  id: number | null;
  name: string;
  nameMn: string | null;
  nameEn: string | null;
}

function jobSkillsOf(job: Record<string, unknown>, langId: 1 | 2): JobSkill[] {
  if (!Array.isArray(job.skills)) return [];
  return job.skills
    .filter(isRecord)
    .map((skill) => {
      const id = numberOrNull(skill.id);
      const nameMn = stringOrNull(skill.name_mn);
      const nameEn = stringOrNull(skill.name_en);
      const name = (langId === 1 ? nameMn ?? nameEn : nameEn ?? nameMn) ?? "";
      return { id: id !== null && id > 0 ? Math.trunc(id) : null, name, nameMn, nameEn };
    })
    .filter((skill) => skill.id !== null || skill.name);
}

function compareSkills(jobSkills: JobSkill[], cvSkills: CvSkill[]): { matched: JobSkill[]; missing: JobSkill[] } {
  const cvIds = new Set(cvSkills.map((skill) => skill.id).filter((id): id is number => id !== null));
  const cvNames = new Set(cvSkills.map((skill) => normalizeName(skill.name)).filter(Boolean));
  const matched: JobSkill[] = [];
  const missing: JobSkill[] = [];
  for (const skill of jobSkills) {
    const byId = skill.id !== null && cvIds.has(skill.id);
    const byName = [skill.name, skill.nameMn, skill.nameEn]
      .filter((value): value is string => Boolean(value))
      .some((value) => cvNames.has(normalizeName(value)));
    if (byId || byName) matched.push(skill);
    else missing.push(skill);
  }
  return { matched, missing };
}

export function registerJobTools(server: McpServer, client: ZangiaClient): void {
  server.registerTool(
    "zangia_job_fit",
    {
      title: "Analyze how well a job fits your CV",
      description:
        "Compare a job's required skills against the signed-in user's CV, check CV completeness, check whether the job is still open/already applied, and request Zangia's skill-compatibility score. Use action='analyze' before applying or when the user asks how to make their CV fit a job. action='check' refreshes Zangia's compatibility score; action='get' reads the cached score.",
      inputSchema: z.object({
        jobCode: jobCodeSchema,
        langId: langIdSchema.default(1),
        action: z.enum(["analyze", "check", "get"]).default("analyze"),
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    async (args) =>
      handle(async () => {
        const job = await fetchJob(client, args.jobCode);
        const jobId = stringOrNull(job.id);
        if (!jobId) throw new ToolInputError(`Job '${args.jobCode}' has no numeric id in Zangia's response.`);

        if (args.action === "check") {
          const response = await client.request<unknown>("POST", "/job/public/check-skill-compatibility", {
            auth: "required",
            body: { job_id: jobId, lang_id: args.langId },
          });
          return { action: "check", jobId, jobCode: args.jobCode, langId: args.langId, compatibility: unwrapData(response) ?? response };
        }

        if (args.action === "get") {
          const response = await client.request<unknown>("GET", "/job/public/get-skill-compatibility", {
            auth: "required",
            query: { job_id: jobId },
          });
          return { action: "get", jobId, jobCode: args.jobCode, langId: args.langId, compatibility: unwrapData(response) ?? null };
        }

        const cvState = await fetchCvState(client);
        const cv = cvState.cv;
        const percent = cvPercentOf(cv);
        const jobSkills = jobSkillsOf(job, args.langId);
        const cvSkills = extractCvSkills(cv, args.langId);
        const { matched, missing } = compareSkills(jobSkills, cvSkills);
        const alreadyApplied = job.isApplicant === true;
        const active = job.isActive === true && job.isArchive !== true;
        const cvReady = cvState.hasCv && cvIsApplyReady(percent);

        let compatibility: unknown = null;
        let compatibilityError: string | undefined;
        try {
          const response = await client.request<unknown>("POST", "/job/public/check-skill-compatibility", {
            auth: "required",
            body: { job_id: jobId, lang_id: args.langId },
          });
          compatibility = unwrapData(response) ?? response;
        } catch (error) {
          compatibilityError = sanitizeMessage(error instanceof Error ? error.message : String(error));
        }

        const canApply = active && !alreadyApplied && cvReady;
        const compatibilityScore = isRecord(compatibility) ? numberOrNull(compatibility.score) : null;
        const nextSteps: string[] = [];
        if (alreadyApplied) {
          nextSteps.push("The account has already applied to this job; no further application action is needed.");
        } else if (!active) {
          nextSteps.push("This job is closed, archived, or not accepting applications.");
        }
        if (!cvState.hasCv) {
          nextSteps.push(
            "The account has no CV yet. Create one with zangia_edit_cv action='init' langId=1, then add base/contact/about/education/experience/skills.",
          );
        } else if (!cvReady) {
          nextSteps.push(
            `Raise CV completeness to at least 60% in Mongolian or English (currently mn=${percent.mn ?? "unknown"}%, en=${percent.en ?? "unknown"}%). Use zangia_get_cv and zangia_edit_cv to fill missing sections.`,
          );
        }
        if (missing.length > 0) {
          nextSteps.push(
            `Add the missing job skills to the CV (${missing.map((skill) => skill.name || skill.nameEn || skill.nameMn || "unnamed").join(", ")}). Look up skill ids with zangia_reference_data kind='skills', then use zangia_edit_cv action='create' section='skill'.`,
          );
        }
        if (canApply) {
          nextSteps.push("The CV meets the 60% threshold and the job is open: call zangia_apply_to_job with this jobCode.");
        }

        return {
          action: "analyze",
          job: {
            id: jobId,
            code: args.jobCode,
            title: stringOrNull(job.title),
            company: isRecord(job.company) ? stringOrNull(job.company.name) : null,
            active,
            alreadyApplied,
          },
          langId: args.langId,
          hasCv: cvState.hasCv,
          cvPercent: percent,
          cvApplyReady: cvReady,
          jobSkills,
          cvSkills,
          matchedSkills: matched,
          missingSkills: missing,
          serverCompatibility: compatibility,
          compatibilityScore,
          ...(compatibilityError ? { compatibilityError } : {}),
          canApply,
          nextSteps,
        };
      }),
  );

  server.registerTool(
    "zangia_apply_to_job",
    {
      title: "Apply to a Zangia job with the account's CV",
      description:
        "Submit the signed-in user's Zangia CV to a job. Before sending, it checks that the job is open, not already applied, and that the CV is at least 60% complete in Mongolian or English (Zangia's own rule). The application uses the account's saved CV (language is not selectable in this endpoint). This performs a real application on Zangia.mn.",
      inputSchema: z.object({
        jobCode: jobCodeSchema,
      }),
      annotations: WRITE,
    },
    async ({ jobCode }) =>
      handle(async () => {
        const job = await fetchJob(client, jobCode);
        const jobId = stringOrNull(job.id);
        if (!jobId) throw new ToolInputError(`Job '${jobCode}' has no numeric id in Zangia's response.`);
        const summary = {
          id: jobId,
          code: jobCode,
          title: stringOrNull(job.title),
          company: isRecord(job.company) ? stringOrNull(job.company.name) : null,
        };

        if (job.isApplicant === true) {
          return {
            applied: false,
            reason: "already_applied",
            job: summary,
            message: "The signed-in account has already applied to this job.",
          };
        }
        if (job.isActive !== true || job.isArchive === true) {
          return {
            applied: false,
            reason: "job_not_open",
            job: summary,
            message: "This job is not active or is archived, so Zangia does not accept applications.",
          };
        }

        const cvState = await fetchCvState(client);
        if (!cvState.hasCv) {
          return {
            applied: false,
            reason: "cv_missing",
            job: summary,
            cvPercent: { mn: null, en: null },
            message: "The account has no CV yet. Create one with zangia_edit_cv action='init', fill at least 60% of it, then retry.",
          };
        }
        const percent = cvPercentOf(cvState.cv);
        const hasKnownPercent = percent.mn !== null || percent.en !== null;
        if (hasKnownPercent && !cvIsApplyReady(percent)) {
          return {
            applied: false,
            reason: "cv_incomplete",
            job: summary,
            cvPercent: percent,
            message:
              "Zangia requires a CV that is at least 60% complete in Mongolian or English before applying. Improve the CV with zangia_get_cv / zangia_edit_cv, then retry.",
          };
        }

        const response = await client.request<unknown>("POST", `/applicants/send/${encodeURIComponent(jobId)}`, {
          auth: "required",
        });
        const result = unwrapData(response);
        const rejected = result === false || (isRecord(result) && result.success === false);
        if (rejected) {
          return {
            applied: false,
            reason: "rejected_by_zangia",
            job: summary,
            cvPercent: percent,
            message: "Zangia did not confirm the application. Check the CV and job status, then retry.",
            response,
          };
        }
        return {
          applied: true,
          job: summary,
          cvPercent: percent,
          message: "Application sent successfully.",
          response,
        };
      }),
  );

  server.registerTool(
    "zangia_job_insight",
    {
      title: "Get Zangia job applicant insight",
      description:
        "Fetch Zangia Plus applicant-insight data for a job (for example salary/competition insights). Requires the signed-in account and likely Zangia Plus. companyId is resolved from the job automatically.",
      inputSchema: z.object({
        jobCode: jobCodeSchema,
        companyId: z.number().int().positive().optional().describe("Override company id if the job payload does not include it."),
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      handle(async () => {
        const job = await fetchJob(client, args.jobCode);
        const jobId = stringOrNull(job.id);
        if (!jobId) throw new ToolInputError(`Job '${args.jobCode}' has no numeric id in Zangia's response.`);
        const companyId =
          args.companyId ?? (isRecord(job.company) ? numberOrNull(job.company.id) : null);
        if (!companyId) throw new ToolInputError("companyId could not be resolved from the job; pass companyId explicitly.");
        const response = await client.request<unknown>("GET", `/applicants/insight-data/${encodeURIComponent(jobId)}`, {
          auth: "required",
          headers: { "company-id": String(companyId) },
        });
        return {
          job: { id: jobId, code: args.jobCode, title: stringOrNull(job.title) },
          companyId,
          insight: unwrapData(response) ?? response,
        };
      }),
  );

  server.registerTool(
    "zangia_saved_jobs",
    {
      title: "Manage saved Zangia jobs",
      description:
        "List saved jobs, list saved job ids, or toggle a job in the signed-in account's saved list (saving and unsaving use the same toggle endpoint).",
      inputSchema: z.object({
        action: z.enum(["list", "ids", "toggle"]).default("list"),
        jobCode: z.string().trim().min(1).max(64).optional().describe("Required for action='toggle'."),
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(50).default(10),
      }),
      annotations: WRITE,
    },
    async (args) =>
      handle(async () => {
        if (args.action === "ids") {
          const response = await client.request<unknown>("GET", "/user/job/saved-ids", { auth: "required" });
          const unwrapped = unwrapData(response);
          const ids = Array.isArray(unwrapped) ? unwrapped.map(Number).filter(Number.isFinite) : [];
          return { action: "ids", count: ids.length, jobIds: ids };
        }
        if (args.action === "toggle") {
          if (!args.jobCode) throw new ToolInputError("jobCode is required for action='toggle'.");
          const job = await fetchJob(client, args.jobCode);
          const jobId = stringOrNull(job.id);
          if (!jobId) throw new ToolInputError(`Job '${args.jobCode}' has no numeric id in Zangia's response.`);
          const response = await client.request<unknown>("POST", `/user/job/save/${encodeURIComponent(jobId)}`, {
            auth: "required",
          });
          return {
            action: "toggle",
            job: { id: jobId, code: args.jobCode, title: stringOrNull(job.title) },
            result: unwrapData(response) ?? response,
            note: "Zangia's save endpoint toggles: calling it again removes the job from saved jobs.",
          };
        }
        const response = await client.request<Record<string, unknown>>("GET", "/user/job/saved", {
          auth: "required",
          query: { page: args.page, limit: args.limit },
        });
        const jobs = compactJobs(response);
        return {
          action: "list",
          page: formatNumber(response.page, args.page),
          limit: formatNumber(response.limit, args.limit),
          total: formatNumber(response.total, jobs.length),
          totalPages: formatNumber(response.totalPages, 1),
          count: jobs.length,
          jobs,
        };
      }),
  );
}
