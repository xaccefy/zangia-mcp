import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { ToolInputError, ZangiaClient, unwrapData } from "../zangia/client.js";
import type { CompactJob } from "../zangia/format.js";
import {
  compactCompany,
  compactJobs,
  formatNumber,
  htmlToText,
  localizedName,
  stringOrNull,
  toIsoTime,
} from "../zangia/format.js";
import { READ_ONLY, handle, sanitizeMessage } from "./shared.js";

const jobTypeSchema = z.enum([
  "all",
  "cv",
  "view",
  "share",
  "featured",
  "english",
  "highSalary",
  "part_time",
  "no-experience",
  "45plus",
  "near_me",
  "disability",
  "no_language",
  "student",
  "freelancer",
  "leader",
  "isRemote",
  "onDarkhan",
  "onErdenet",
]);

const jobSearchSchema = z.object({
  search: z.string().trim().max(200).optional().describe("Keyword search, e.g. 'developer', 'нягтлан', 'Fullstack'."),
  page: z.number().int().min(1).default(1).describe("Result page, starting at 1."),
  limit: z.number().int().min(1).max(50).default(10).describe("Results per page (1-50)."),
  type: jobTypeSchema.default("all").describe("Zangia job feed type. 'all' is the normal search feed."),
  branchId: z.number().int().positive().optional().describe("Industry branch id from zangia_reference_data kind='options', option='branch'."),
  professionIds: z.array(z.number().int().positive()).max(20).optional().describe("Profession ids from zangia_reference_data."),
  locationIds: z.array(z.number().int().positive()).max(20).optional().describe("Location ids from zangia_reference_data, option='location'."),
  timeType: z.array(z.number().int().positive()).max(10).optional().describe("Work-time ids from option='worktime'."),
  level: z.array(z.number().int().positive()).max(10).optional().describe("Job level ids from option='position_level'."),
  salaryMin: z.number().int().min(0).optional().describe("Minimum monthly salary in MNT."),
  salaryMax: z.number().int().min(0).optional().describe("Maximum monthly salary in MNT."),
  dayAgo: z.number().int().min(0).max(365).optional().describe("Only jobs posted within the last N days."),
  sortBy: z.string().trim().max(40).optional().describe("Sort field; the site default is 'sortTime'."),
  sortOrder: z.enum(["asc", "desc"]).optional().describe("Sort direction; default 'desc'."),
});

const referenceSchema = z.object({
  kind: z
    .enum(["options", "professions", "job_professions", "profession_search", "skills", "cv_companies", "schools", "home_search"])
    .describe(
      "What to look up: options (static dictionaries), professions (by branch, for CV target positions), job_professions (job filter), profession_search (free text), skills (CV skills), cv_companies (company picker for CV experience), schools (for CV education), home_search (job title suggestions).",
    ),
  option: z
    .enum([
      "branch",
      "profession_branch",
      "location",
      "worktime",
      "position_level",
      "salary",
      "degree",
      "country",
      "cv_attach",
      "language_rate",
      "art_rate",
      "sport_rate",
    ])
    .optional()
    .describe("Required when kind='options'. Selects the dictionary."),
  branchId: z.number().int().positive().optional().describe("Industry branch id for professions/job_professions/profession_branch."),
  search: z.string().trim().max(120).optional().describe("Search text for skills, cv_companies, schools, profession_search."),
  query: z.string().trim().max(120).optional().describe("Search text for home_search."),
  groupId: z.number().int().min(1).max(6).optional().describe("Skill group: 1 personal, 2 language, 3 computer, 4 art, 5 sport, 6 professional."),
  countryId: z.number().int().positive().optional().describe("Country id for schools (1 = Mongolia)."),
  categoryId: z.number().int().positive().optional().describe("Education level id for schools (same as education.levelId)."),
  page: z.number().int().min(1).default(1).describe("Page number."),
  limit: z.number().int().min(1).max(100).default(20).describe("Results per page."),
});

export function registerPublicTools(server: McpServer, client: ZangiaClient): void {
  server.registerTool(
    "zangia_search_jobs",
    {
      title: "Search Zangia jobs",
      description:
        "Search public job postings on Zangia.mn with keyword, industry, profession, location, work-time, level, salary, and recency filters. Returns compact job cards (id, code, title, company, salary, location, postedAt, URL). Use zangia_get_job with a job code for full details.",
      inputSchema: jobSearchSchema,
      annotations: READ_ONLY,
    },
    async (args) =>
      handle(async () => {
        const response = await client.request<Record<string, unknown>>("GET", "/job/public/list/search", {
          query: {
            search: args.search,
            page: args.page,
            limit: args.limit,
            type: args.type,
            branchId: args.branchId,
            professionIds: args.professionIds,
            locationIds: args.locationIds,
            timeType: args.timeType,
            level: args.level,
            salaryMin: args.salaryMin,
            salaryMax: args.salaryMax,
            dayAgo: args.dayAgo,
            sortBy: args.sortBy,
            sortOrder: args.sortOrder,
          },
        });
        const jobs = compactJobs(response);
        return {
          query: {
            search: args.search ?? null,
            type: args.type,
            branchId: args.branchId ?? null,
            professionIds: args.professionIds ?? [],
            locationIds: args.locationIds ?? [],
            timeType: args.timeType ?? [],
            level: args.level ?? [],
            salaryMin: args.salaryMin ?? null,
            salaryMax: args.salaryMax ?? null,
            dayAgo: args.dayAgo ?? null,
          },
          page: formatNumber(response.page, args.page),
          limit: formatNumber(response.limit, args.limit),
          total: formatNumber(response.total, jobs.length),
          totalPages: formatNumber(response.totalPages, 1),
          count: jobs.length,
          jobs,
        };
      }),
  );

  server.registerTool(
    "zangia_get_job",
    {
      title: "Get Zangia job details",
      description:
        "Fetch one job posting by its Zangia job code (the short code in https://www.zangia.mn/job/<code>, e.g. 'oo963gnh48'). Returns clean plain-text description/requirements, required skills, benefits, salary, company, and whether the signed-in account has already applied. View tracking is disabled so agent reads do not inflate counters.",
      inputSchema: z.object({
        jobCode: z.string().trim().min(1).max(64).describe("Job code from search results or the job URL, not the numeric job id."),
      }),
      annotations: READ_ONLY,
    },
    async ({ jobCode }) =>
      handle(async () => {
        const raw = await client.request<Record<string, unknown>>("GET", `/job/public/detail/${encodeURIComponent(jobCode)}`, {
          query: { trackView: "0" },
          auth: "optional",
        });
        const job = unwrapData<Record<string, unknown>>(raw);
        if (!job || typeof job !== "object") throw new ToolInputError(`Job '${jobCode}' was not found.`);
        return formatJobDetail(job);
      }),
  );

  server.registerTool(
    "zangia_search_companies",
    {
      title: "Search Zangia companies",
      description:
        "Search employers on Zangia.mn. Returns compact company cards with id, alias, industry, follower and job counts. Use zangia_get_company with the alias for full company info and open jobs.",
      inputSchema: z.object({
        search: z.string().trim().max(120).optional().describe("Company name or keyword."),
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(50).default(10),
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      handle(async () => {
        const response = await client.request<Record<string, unknown>>("GET", "/company/public/list", {
          query: { search: args.search, page: args.page, limit: args.limit },
        });
        const data = Array.isArray(response.data) ? response.data : [];
        const companies = data.map((item) => {
          const compact = compactCompany(item);
          const record = item as Record<string, unknown>;
          return {
            ...compact,
            branch: typeof record.branch === "string" ? record.branch : compact.branch,
            since: toIsoTime(record.since),
          };
        });
        return {
          query: args.search ?? null,
          page: formatNumber(response.page, args.page),
          limit: formatNumber(response.limit, args.limit),
          total: formatNumber(response.total, companies.length),
          totalPages: formatNumber(response.totalPages, 1),
          count: companies.length,
          companies,
        };
      }),
  );

  server.registerTool(
    "zangia_get_company",
    {
      title: "Get Zangia company profile and jobs",
      description:
        "Fetch a company profile by its alias (from search/job results) including plain-text about/vision/mission, industry, size, website, social links, and its open job postings.",
      inputSchema: z.object({
        alias: z.string().trim().min(1).max(160).describe("Company alias, e.g. 'trusthealth'."),
      }),
      annotations: READ_ONLY,
    },
    async ({ alias }) =>
      handle(async () => {
        const raw = await client.request<Record<string, unknown>>("GET", `/company/public/detail/${encodeURIComponent(alias)}`);
        const company = unwrapData<Record<string, unknown>>(raw);
        if (!company || typeof company !== "object") throw new ToolInputError(`Company '${alias}' was not found.`);

        let jobs: CompactJob[] = [];
        let jobsError: string | undefined;
        const companyId = stringOrNull(company.id);
        if (companyId) {
          try {
            const jobsResponse = await client.request<unknown>("GET", `/job/public/list/company/${encodeURIComponent(companyId)}`);
            jobs = compactJobs(jobsResponse);
          } catch (error) {
            jobsError = sanitizeMessage(error instanceof Error ? error.message : String(error));
          }
        }

        return {
          id: stringOrNull(company.id),
          name: stringOrNull(company.name),
          nameIn: stringOrNull(company.nameIn),
          alias: stringOrNull(company.alias),
          active: company.active === 1 || company.active === true,
          membership: stringOrNull(company.membership),
          branch: company.branch,
          location: stringOrNull(company.location),
          address: stringOrNull(company.address),
          registerNum: stringOrNull(company.registerNum),
          foundedYear: stringOrNull(company.founded_year),
          staffCount: typeof company.staffs_cnt === "number" ? company.staffs_cnt : null,
          website: stringOrNull(company.website),
          facebook: stringOrNull(company.facebook),
          instagram: stringOrNull(company.instagram),
          youtube: stringOrNull(company.youtube),
          twitter: stringOrNull(company.twitter),
          since: toIsoTime(company.since),
          followerCount: formatNumber(company.followerCount, 0),
          jobCount: formatNumber(company.jobCount, jobs.length),
          about: htmlToText(company.about),
          vision: htmlToText(company.vision),
          mission: htmlToText(company.mission),
          slogan: htmlToText(company.slogan),
          values: htmlToText(company.valuable),
          jobs,
          ...(jobsError ? { jobsError } : {}),
        };
      }),
  );

  server.registerTool(
    "zangia_related_jobs",
    {
      title: "Get related or suggested jobs",
      description:
        "List jobs related to a given job code ('related', public) or jobs Zangia suggests for the signed-in user ('suggested', requires login).",
      inputSchema: z.object({
        mode: z.enum(["related", "suggested"]).default("related").describe("'related' uses a job code; 'suggested' uses the account's CV and needs login."),
        jobCode: z.string().trim().min(1).max(64).optional().describe("Required when mode='related'."),
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      handle(async () => {
        if (args.mode === "related") {
          if (!args.jobCode) throw new ToolInputError("jobCode is required when mode='related'.");
          const response = await client.request<unknown>("GET", `/job/public/related/${encodeURIComponent(args.jobCode)}`);
          const jobs = compactJobs(unwrapData(response));
          return { mode: "related", jobCode: args.jobCode, count: jobs.length, jobs };
        }
        const response = await client.request<unknown>("GET", "/job/public/suggested", { auth: "required" });
        const jobs = compactJobs(unwrapData(response));
        return { mode: "suggested", count: jobs.length, jobs };
      }),
  );

  server.registerTool(
    "zangia_reference_data",
    {
      title: "Look up Zangia reference data",
      description:
        "Look up ids/names needed by other tools: static options (branches, locations, work-time, job levels, salaries, degrees, countries, attachment types, skill rate scales), CV skills, CV company picker, schools, professions, and job-title suggestions. Use this before creating CV items or filtering jobs.",
      inputSchema: referenceSchema,
      annotations: READ_ONLY,
    },
    async (args) =>
      handle(async () => {
        switch (args.kind) {
          case "options": {
            if (!args.option) {
              throw new ToolInputError(
                "option is required when kind='options' (branch, location, worktime, position_level, salary, degree, country, cv_attach, language_rate, art_rate, sport_rate, profession_branch).",
              );
            }
            const gkey = OPTION_GKEYS[args.option];
            if (args.option === "profession_branch" && !args.branchId) {
              throw new ToolInputError("branchId is required for option='profession_branch'.");
            }
            const data = await client.request<unknown>("GET", "/data/option", {
              query: {
                gkey,
                ...(args.option === "location" ? { withChildren: "true", withExtra: "true" } : {}),
                ...(args.branchId ? { branchId: args.branchId } : {}),
              },
            });
            return { kind: "options", option: args.option, count: Array.isArray(data) ? data.length : 0, options: data };
          }
          case "professions": {
            if (!args.branchId) {
              throw new ToolInputError("branchId is required for kind='professions'. Find branch ids with kind='options', option='branch'.");
            }
            const data = await client.request<unknown>("GET", "/data/professions", { query: { branchId: args.branchId } });
            return { kind: "professions", branchId: args.branchId, count: Array.isArray(data) ? data.length : 0, professions: data };
          }
          case "job_professions": {
            const response = await client.request<unknown>("GET", "/job/public/professions", {
              query: args.branchId ? { branchId: args.branchId } : {},
            });
            const professions = unwrapData<unknown[]>(response);
            return { kind: "job_professions", branchId: args.branchId ?? null, count: Array.isArray(professions) ? professions.length : 0, professions };
          }
          case "profession_search": {
            if (!args.search) throw new ToolInputError("search is required for kind='profession_search'.");
            const response = await client.request<Record<string, unknown>>("GET", "/data/search-professions", {
              query: { search: args.search, limit: args.limit, withParent: "true" },
            });
            return { kind: "profession_search", search: args.search, ...response };
          }
          case "skills": {
            const response = await client.request<Record<string, unknown>>("GET", "/data/cv_skills", {
              query: {
                search: args.search,
                groupId: args.groupId,
                page: args.page,
                limit: args.limit,
              },
            });
            const data = Array.isArray(response.data)
              ? response.data.map((item) => {
                  const record = item as Record<string, unknown>;
                  return { ...record, groupName: SKILL_GROUPS[Number(record.groupId)] ?? null };
                })
              : [];
            return {
              kind: "skills",
              search: args.search ?? null,
              groupId: args.groupId ?? null,
              page: formatNumber(response.page, args.page),
              limit: formatNumber(response.limit, args.limit),
              total: formatNumber(response.total, data.length),
              totalPages: formatNumber(response.totalPages, 1),
              count: data.length,
              skills: data,
            };
          }
          case "cv_companies": {
            const response = await client.request<Record<string, unknown>>("GET", "/data/cv_companies", {
              query: { search: args.search, page: args.page, limit: args.limit },
            });
            const data = Array.isArray(response.data) ? response.data : [];
            return {
              kind: "cv_companies",
              search: args.search ?? null,
              page: formatNumber(response.page, args.page),
              limit: formatNumber(response.limit, args.limit),
              total: formatNumber(response.total, data.length),
              totalPages: formatNumber(response.totalPages, 1),
              count: data.length,
              companies: data,
            };
          }
          case "schools": {
            if (!args.countryId || !args.categoryId) {
              throw new ToolInputError(
                "countryId and categoryId are required for kind='schools'. categoryId is the education levelId (see option='degree'); countryId is from option='country'.",
              );
            }
            if (!args.search) throw new ToolInputError("search is required for kind='schools' (try a Mongolian name such as 'Монгол').");
            const response = await client.request<Record<string, unknown>>("GET", "/data/cv_schools", {
              query: { countryId: args.countryId, categoryId: args.categoryId, search: args.search, limit: Math.min(args.limit, 50) },
            });
            const data = Array.isArray(response.data)
              ? response.data.map((item) => {
                  const record = item as Record<string, unknown>;
                  return {
                    id: record.id,
                    name: localizedName(record, 1),
                    nameMn: stringOrNull(record.name_mn),
                    nameEn: stringOrNull(record.name_en),
                    companyId: record.companyId ?? 0,
                  };
                })
              : [];
            return { kind: "schools", search: args.search, countryId: args.countryId, categoryId: args.categoryId, count: data.length, schools: data };
          }
          case "home_search": {
            if (!args.query) throw new ToolInputError("query is required for kind='home_search'.");
            const data = await client.request<unknown>("GET", "/job/public/homesearch", { query: { query: args.query } });
            return { kind: "home_search", query: args.query, suggestions: data };
          }
          default:
            throw new ToolInputError(`Unsupported reference kind '${String(args.kind)}'.`);
        }
      }),
  );
}

function formatJobDetail(job: Record<string, unknown>): Record<string, unknown> {
  const salary = (job.salary && typeof job.salary === "object" ? job.salary : {}) as Record<string, unknown>;
  const company = (job.company && typeof job.company === "object" ? job.company : {}) as Record<string, unknown>;
  const timetype = job.timetype && typeof job.timetype === "object" ? (job.timetype as Record<string, unknown>) : null;
  const branch = job.branch && typeof job.branch === "object" ? (job.branch as Record<string, unknown>) : null;
  const jobLevel = job.jobLevel && typeof job.jobLevel === "object" ? (job.jobLevel as Record<string, unknown>) : null;
  const code = stringOrNull(job.code);

  return {
    id: stringOrNull(job.id),
    code,
    title: stringOrNull(job.title),
    url: code ? `https://www.zangia.mn/job/${encodeURIComponent(code)}` : null,
    active: job.isActive === true,
    archived: job.isArchive === true,
    alreadyApplied: job.isApplicant === true,
    isEnglish: Boolean(job.isEnglish && Number(job.isEnglish) !== 0),
    salary: {
      phrase: stringOrNull(salary.phrase),
      min: typeof salary.min === "number" ? salary.min : null,
      max: typeof salary.max === "number" ? salary.max : null,
    },
    location: stringOrNull(job.location),
    address: stringOrNull(job.address),
    lat: typeof job.lat === "number" ? job.lat : null,
    lng: typeof job.lng === "number" ? job.lng : null,
    branch: branch
      ? { id: branch.id ?? null, nameMn: stringOrNull(branch.name_mn), nameEn: stringOrNull(branch.name_en) }
      : null,
    jobLevel: jobLevel
      ? { id: jobLevel.id ?? null, nameMn: stringOrNull(jobLevel.name_mn), nameEn: stringOrNull(jobLevel.name_en) }
      : null,
    timeType: timetype
      ? { id: timetype.id ?? null, nameMn: stringOrNull(timetype.name_mn), nameEn: stringOrNull(timetype.name_en) }
      : null,
    timeSalary: Boolean(job.timeSalary),
    postedAt: toIsoTime(job.time ?? job.sortTime),
    applies: formatNumber(job.applies ?? job.cvCnt, 0),
    cvCount: formatNumber(job.cvCnt, 0),
    company: {
      id: stringOrNull(company.id),
      name: stringOrNull(company.name),
      alias: stringOrNull(company.alias),
      branch: stringOrNull(company.branch),
      logo: stringOrNull(company.logo),
      website: stringOrNull(company.website),
      facebook: stringOrNull(company.facebook),
      followerCount: formatNumber(company.followerCount, 0),
      jobCount: formatNumber(company.jobCount, 0),
    },
    skills: Array.isArray(job.skills)
      ? job.skills.map((item) => {
          const skill = item as Record<string, unknown>;
          return {
            id: skill.id ?? null,
            nameMn: stringOrNull(skill.name_mn),
            nameEn: stringOrNull(skill.name_en),
            categoryId: skill.cat_id ?? null,
          };
        })
      : [],
    benefits: Array.isArray(job.benefits)
      ? job.benefits.map((item) => {
          const benefit = item as Record<string, unknown>;
          return { id: benefit.id ?? null, nameMn: stringOrNull(benefit.name_mn), nameEn: stringOrNull(benefit.name_en) };
        })
      : [],
    description: htmlToText(job.description),
    requirements: htmlToText(job.requirements),
    additional: htmlToText(job.additional),
    mentorshipProgram: job.mentorshipProgram ?? null,
  };
}

const OPTION_GKEYS: Record<string, string> = {
  branch: "branch",
  profession_branch: "pro_branch",
  location: "location",
  worktime: "worktime",
  position_level: "position_level",
  salary: "salary",
  degree: "degree",
  country: "country",
  cv_attach: "cv_attach",
  language_rate: "lang_rate",
  art_rate: "art_rate",
  sport_rate: "sport_rate",
};

const SKILL_GROUPS: Record<number, string> = {
  1: "personal",
  2: "language",
  3: "computer",
  4: "art",
  5: "sport",
  6: "professional",
};
