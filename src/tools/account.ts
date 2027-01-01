import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { ToolInputError, ZangiaClient, unwrapData } from "../zangia/client.js";
import { isRecord } from "../zangia/guards.js";
import { compactCompany, formatNumber, stringOrNull } from "../zangia/format.js";
import { DESTRUCTIVE, READ_ONLY, WRITE, handle, sanitizeMessage } from "./shared.js";

function sanitizeProfile(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  const safe: Record<string, unknown> = { ...raw };
  // /user mirrors the login session object, including bearer tokens. Never expose those to the agent.
  delete safe.token;
  delete safe.old_token;
  return safe;
}

const alertFiltersSchema = {
  search: z.string().trim().max(200).optional().describe("Search keyword stored in the alert."),
  type: z.string().trim().max(40).optional().describe("Job feed type, e.g. all, cv, part_time."),
  branchId: z.number().int().positive().optional(),
  professionIds: z.array(z.number().int().positive()).max(20).optional(),
  locationIds: z.array(z.number().int().positive()).max(20).optional(),
  level: z.array(z.number().int().positive()).max(10).optional(),
  timeType: z.array(z.number().int().positive()).max(10).optional(),
  salaryMin: z.number().int().min(0).optional(),
  salaryMax: z.number().int().min(0).optional(),
};

function alertFilters(args: {
  search?: string;
  type?: string;
  branchId?: number;
  professionIds?: number[];
  locationIds?: number[];
  level?: number[];
  timeType?: number[];
  salaryMin?: number;
  salaryMax?: number;
}): Record<string, string> {
  const filters: Record<string, string> = {};
  if (args.search) filters.search = args.search;
  if (args.type) filters.type = args.type;
  if (args.branchId) filters.branchId = String(args.branchId);
  if (args.professionIds?.length) filters.professionIds = args.professionIds.join(",");
  if (args.locationIds?.length) filters.locationIds = args.locationIds.join(",");
  if (args.level?.length) filters.level = args.level.join(",");
  if (args.timeType?.length) filters.timeType = args.timeType.join(",");
  if (args.salaryMin !== undefined) filters.salaryMin = String(args.salaryMin);
  if (args.salaryMax !== undefined) filters.salaryMax = String(args.salaryMax);
  return filters;
}

function countActiveAlertFilters(args: Parameters<typeof alertFilters>[0]): number {
  let count = 0;
  if (args.search) count += 1;
  if (args.type && args.type !== "all") count += 1;
  if (args.branchId) count += 1;
  if (args.professionIds?.length) count += 1;
  if (args.locationIds?.length) count += 1;
  if (args.level?.length) count += 1;
  if (args.timeType?.length) count += 1;
  if ((args.salaryMin ?? 0) > 0 || (args.salaryMax ?? 0) > 0) count += 1;
  return count;
}

export function registerAccountTools(server: McpServer, client: ZangiaClient): void {
  server.registerTool(
    "zangia_account_overview",
    {
      title: "Get Zangia account overview",
      description:
        "Get the signed-in job-seeker's Zangia profile, account summary (including Zangia Plus/plan info if present), and dashboard statistics. Requires ZANGIA_USERNAME/ZANGIA_PASSWORD or ZANGIA_TOKEN.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () =>
      handle(async () => {
        const profileRaw = await client.request<unknown>("GET", "/user", { auth: "required" });
        const profile = sanitizeProfile(unwrapData<unknown>(profileRaw));
        const [summaryResult, statsResult] = await Promise.allSettled([
          client.request<unknown>("GET", "/user/summary", { auth: "required" }),
          client.request<unknown>("GET", "/user/dashboard-stats", { auth: "required" }),
        ]);
        return {
          profile: profile ?? null,
          summary: summaryResult.status === "fulfilled" ? unwrapData(summaryResult.value) : null,
          stats: statsResult.status === "fulfilled" ? unwrapData(statsResult.value) : null,
          ...(summaryResult.status === "rejected"
            ? { summaryError: sanitizeMessage(summaryResult.reason instanceof Error ? summaryResult.reason.message : String(summaryResult.reason)) }
            : {}),
          ...(statsResult.status === "rejected"
            ? { statsError: sanitizeMessage(statsResult.reason instanceof Error ? statsResult.reason.message : String(statsResult.reason)) }
            : {}),
        };
      }),
  );

  server.registerTool(
    "zangia_update_contact",
    {
      title: "Change Zangia login email or phone (OTP flow)",
      description:
        "Start and complete Zangia's OTP flow to change the account's login email or phone number. Call action='send_otp' with type/value, then action='verify_otp' with the code from the user, then action='confirm' with the same type/value. If verify_otp returns conflictUser, confirming transfers that contact from another Zangia account to this one.",
      inputSchema: z.object({
        action: z.enum(["send_otp", "verify_otp", "confirm"]),
        type: z.enum(["email", "phone"]),
        value: z.string().trim().min(3).max(120).describe("New email address or 8-digit Mongolian phone number."),
        code: z.string().trim().min(1).max(12).optional().describe("OTP code from the user's email/SMS; required for action='verify_otp'."),
      }),
      annotations: DESTRUCTIVE,
    },
    async (args) =>
      handle(async () => {
        const value = args.type === "email" ? args.value.trim() : args.value.replace(/[\s-]/g, "");
        if (args.type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
          throw new ToolInputError("value must be a valid email address when type='email'.");
        }
        if (args.type === "phone" && !/^\d{8}$/.test(value)) {
          throw new ToolInputError("value must be an 8-digit Mongolian phone number when type='phone'.");
        }
        const contact = args.type === "email" ? { email: value } : { phone: value };

        if (args.action === "send_otp") {
          const response = await client.request<Record<string, unknown>>("POST", "/user/contact-change/send-otp", {
            auth: "required",
            body: contact,
          });
          const data = unwrapData<Record<string, unknown>>(response);
          return {
            action: "send_otp",
            type: args.type,
            value,
            sent: isRecord(data) ? data.sent === true : false,
            message: stringOrNull(response.message) ?? "If the contact is valid, Zangia sent a verification code.",
          };
        }

        if (args.action === "verify_otp") {
          if (!args.code) throw new ToolInputError("code is required for action='verify_otp'.");
          const response = await client.request<Record<string, unknown>>("POST", "/user/contact-change/verify-otp", {
            auth: "required",
            body: { ...contact, code: args.code },
          });
          const data = unwrapData<Record<string, unknown>>(response);
          const conflictUser = isRecord(data) && isRecord(data.conflictUser) ? data.conflictUser : null;
          return {
            action: "verify_otp",
            type: args.type,
            value,
            verified: isRecord(data) ? data.verified === true : false,
            conflictUser,
            message: stringOrNull(response.message),
            ...(conflictUser
              ? {
                  warning:
                    "This email/phone belongs to another Zangia account. Calling action='confirm' will transfer it to this account; the other account may lose that login method.",
                }
              : {}),
          };
        }

        const response = await client.request<unknown>("POST", "/user/contact-change/confirm", {
          auth: "required",
          body: contact,
        });
        return {
          action: "confirm",
          type: args.type,
          value,
          confirmed: true,
          result: unwrapData(response) ?? response,
          note: `Login ${args.type} changed to ${value}. Update ZANGIA_USERNAME in the MCP environment so future logins use the new ${args.type}.`,
        };
      }),
  );

  server.registerTool(
    "zangia_change_password",
    {
      title: "Change Zangia account password",
      description:
        "Change the signed-in Zangia account password. Zangia requires 8-20 characters with uppercase, lowercase, digit, and special character. After success this server disables automatic re-login; update ZANGIA_PASSWORD in the MCP environment and restart.",
      inputSchema: z.object({
        currentPassword: z.string().min(1).describe("Current password."),
        newPassword: z.string().min(1).describe("New password (8-20 chars, upper/lower/digit/special)."),
        confirmPassword: z.string().min(1).describe("Repeat newPassword."),
      }),
      annotations: DESTRUCTIVE,
    },
    async (args) =>
      handle(async () => {
        if (args.newPassword !== args.confirmPassword) {
          throw new ToolInputError("newPassword and confirmPassword do not match.");
        }
        if (args.newPassword === args.currentPassword) {
          throw new ToolInputError("newPassword must be different from currentPassword.");
        }
        const policy = [
          { label: "8-20 characters", ok: args.newPassword.length >= 8 && args.newPassword.length <= 20 },
          { label: "an uppercase letter", ok: /[A-Z]/.test(args.newPassword) },
          { label: "a lowercase letter", ok: /[a-z]/.test(args.newPassword) },
          { label: "a digit", ok: /[0-9]/.test(args.newPassword) },
          { label: "a special character", ok: /[!@#$%^&*(),.?":{}|<>]/.test(args.newPassword) },
        ];
        const failed = policy.filter((rule) => !rule.ok).map((rule) => rule.label);
        if (failed.length > 0) {
          throw new ToolInputError(`newPassword must contain: ${failed.join(", ")}.`);
        }

        const response = await client.request<unknown>("POST", "/auth/change-password", {
          auth: "required",
          body: {
            currentPassword: args.currentPassword,
            newPassword: args.newPassword,
            confirmPassword: args.confirmPassword,
          },
        });
        client.disableRelogin();
        return {
          changed: true,
          result: unwrapData(response) ?? response,
          note: "Password changed. Automatic re-login is now disabled in this process; update ZANGIA_PASSWORD in the MCP server environment and restart the server.",
        };
      }),
  );

  server.registerTool(
    "zangia_transactions",
    {
      title: "Get Zangia transactions and Zangia Plus report",
      description:
        "List account transactions, fetch one transaction by id, or fetch the Zangia Plus report for the signed-in user.",
      inputSchema: z.object({
        action: z.enum(["list", "detail", "zangia_plus_report"]).default("list"),
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(50).default(10),
        transactionId: z.union([z.string().trim().min(1), z.number().int().positive()]).optional().describe("Required for action='detail'."),
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      handle(async () => {
        if (args.action === "detail") {
          if (args.transactionId === undefined) throw new ToolInputError("transactionId is required for action='detail'.");
          const response = await client.request<unknown>("GET", `/user/transaction/${encodeURIComponent(String(args.transactionId))}`, {
            auth: "required",
          });
          return { action: "detail", transaction: unwrapData(response) ?? response };
        }
        if (args.action === "zangia_plus_report") {
          const response = await client.request<unknown>("GET", "/user/zangia-plus/report", { auth: "required" });
          return { action: "zangia_plus_report", report: unwrapData(response) ?? response };
        }
        const response = await client.request<Record<string, unknown>>("GET", "/user/transactions", {
          auth: "required",
          query: { page: args.page, limit: args.limit },
        });
        return {
          action: "list",
          page: formatNumber(response.page, args.page),
          limit: formatNumber(response.limit, args.limit),
          total: formatNumber(response.total, Array.isArray(response.data) ? response.data.length : 0),
          totalPages: formatNumber(response.totalPages, 1),
          response,
        };
      }),
  );

  server.registerTool(
    "zangia_search_alerts",
    {
      title: "Manage Zangia job search alerts",
      description:
        "List saved search alerts, check whether the current filters have an alert, create an alert (needs at least two filter groups), pause/resume an alert, or unsubscribe with an email token. Filters use the same ids as zangia_search_jobs.",
      inputSchema: z.object({
        action: z.enum(["list", "check", "create", "set_active", "unsubscribe"]).default("list"),
        alertId: z.union([z.number().int().positive(), z.string().trim().min(1)]).optional().describe("Alert id for action='set_active'."),
        active: z.boolean().optional().describe("Desired active state for action='set_active'."),
        token: z.string().trim().min(1).optional().describe("Unsubscribe token for action='unsubscribe'."),
        ...alertFiltersSchema,
      }),
      annotations: WRITE,
    },
    async (args) =>
      handle(async () => {
        const filters = alertFilters(args);
        if (args.action === "list") {
          const response = await client.request<unknown>("GET", "/search-alerts", { auth: "required" });
          const alerts = unwrapData(response) ?? response;
          return { action: "list", count: Array.isArray(alerts) ? alerts.length : 0, alerts };
        }
        if (args.action === "check") {
          const response = await client.request<unknown>("GET", "/search-alerts/check", {
            auth: "required",
            query: filters,
          });
          return { action: "check", filters, check: unwrapData(response) ?? response };
        }
        if (args.action === "create") {
          if (countActiveAlertFilters(args) < 2) {
            throw new ToolInputError(
              "Creating a search alert requires at least two filter groups (for example search + locationIds, or branchId + salaryMin).",
            );
          }
          const response = await client.request<unknown>("POST", "/search-alerts", {
            auth: "required",
            body: filters,
          });
          return { action: "create", filters, created: unwrapData(response) ?? response };
        }
        if (args.action === "set_active") {
          if (args.alertId === undefined) throw new ToolInputError("alertId is required for action='set_active'.");
          if (args.active === undefined) throw new ToolInputError("active is required for action='set_active'.");
          const response = await client.request<unknown>("PATCH", `/search-alerts/${encodeURIComponent(String(args.alertId))}`, {
            auth: "required",
            body: { active: args.active },
          });
          return { action: "set_active", alertId: args.alertId, active: args.active, updated: unwrapData(response) ?? response };
        }
        if (!args.token) throw new ToolInputError("token is required for action='unsubscribe'.");
        const response = await client.request<unknown>("POST", "/search-alerts/unsubscribe", {
          auth: "optional",
          body: { token: args.token },
        });
        return { action: "unsubscribe", unsubscribed: unwrapData(response) ?? response };
      }),
  );

  server.registerTool(
    "zangia_company_follow",
    {
      title: "Follow or list followed Zangia companies",
      description:
        "Toggle following a company (follow/unfollow use the same toggle endpoint), list followed companies, or list followed company ids for the signed-in account.",
      inputSchema: z.object({
        action: z.enum(["toggle", "list", "ids"]).default("list"),
        company: z.string().trim().min(1).max(160).optional().describe("Company alias or numeric id; required for action='toggle'."),
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(50).default(10),
      }),
      annotations: WRITE,
    },
    async (args) =>
      handle(async () => {
        if (args.action === "ids") {
          const response = await client.request<unknown>("GET", "/company/public/followed-ids", { auth: "required" });
          const unwrapped = unwrapData(response);
          const ids = Array.isArray(unwrapped) ? unwrapped.map(Number).filter(Number.isFinite) : [];
          return { action: "ids", count: ids.length, companyIds: ids };
        }
        if (args.action === "toggle") {
          if (!args.company) throw new ToolInputError("company is required for action='toggle'.");
          let companyId = /^\d+$/.test(args.company) ? args.company : null;
          if (!companyId) {
            const detail = unwrapData<Record<string, unknown>>(
              await client.request<unknown>("GET", `/company/public/detail/${encodeURIComponent(args.company)}`),
            );
            companyId = isRecord(detail) ? stringOrNull(detail.id) : null;
          }
          if (!companyId) throw new ToolInputError(`Company '${args.company}' was not found or has no numeric id.`);
          const response = await client.request<unknown>("POST", `/company/public/follow/${encodeURIComponent(companyId)}`, {
            auth: "required",
          });
          const data = unwrapData(response);
          const followed = isRecord(data)
            ? data.followed === true
            : isRecord(response)
              ? response.followed === true
              : Boolean(data);
          return {
            action: "toggle",
            company: args.company,
            companyId,
            followed,
            note: "Zangia's follow endpoint toggles: calling it again unfollows the company.",
          };
        }
        const response = await client.request<Record<string, unknown>>("GET", "/company/public/followed", {
          auth: "required",
          query: { page: args.page, limit: args.limit },
        });
        const rawCompanies = Array.isArray(response.data) ? response.data : [];
        const companies = rawCompanies.map((item) => compactCompany(item));
        return {
          action: "list",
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
    "zangia_cv_offers",
    {
      title: "Manage Zangia CV offers and CV viewers",
      description:
        "List job offers sent to the signed-in user's CV, respond to an offer (status=2 accepts, status=3 declines), or list companies that viewed the CV (legacy and new endpoints).",
      inputSchema: z.object({
        action: z.enum(["offers", "respond", "viewed", "viewed_new"]).default("offers"),
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(50).default(10),
        offerId: z.union([z.number().int().positive(), z.string().trim().min(1)]).optional().describe("Offer id for action='respond'."),
        status: z.union([z.literal(2), z.literal(3)]).optional().describe("2 = accept offer, 3 = decline offer."),
      }),
      annotations: WRITE,
    },
    async (args) =>
      handle(async () => {
        if (args.action === "respond") {
          if (args.offerId === undefined) throw new ToolInputError("offerId is required for action='respond'.");
          if (args.status === undefined) throw new ToolInputError("status is required for action='respond' (2 = accept, 3 = decline).");
          const response = await client.request<unknown>("POST", "/user/cv/cv-offers-accept", {
            auth: "required",
            body: { offerId: args.offerId, status: args.status },
          });
          return {
            action: "respond",
            offerId: args.offerId,
            status: args.status,
            result: unwrapData(response) ?? response,
            note: args.status === 2 ? "Offer accepted." : "Offer declined.",
          };
        }
        if (args.action === "viewed" || args.action === "viewed_new") {
          const path = args.action === "viewed" ? "/user/cv/cv-viewed-companies" : "/user/cv/cv-viewed-companies-new";
          const response = await client.request<Record<string, unknown>>("GET", path, {
            auth: "required",
            query: { page: args.page, limit: args.limit },
          });
          const data = Array.isArray(response.data) ? response.data : [];
          return {
            action: args.action,
            page: formatNumber(response.page, args.page),
            limit: formatNumber(response.limit, args.limit),
            total: formatNumber(response.total, data.length),
            totalPages: formatNumber(response.totalPages, 1),
            count: data.length,
            response,
          };
        }
        const response = await client.request<Record<string, unknown>>("GET", "/user/cv/cv-offers-list", {
          auth: "required",
          query: { page: args.page, limit: args.limit },
        });
        const offers = Array.isArray(response.data) ? response.data : [];
        return {
          action: "offers",
          page: formatNumber(response.page, args.page),
          limit: formatNumber(response.limit, args.limit),
          total: formatNumber(response.total, offers.length),
          totalPages: formatNumber(response.totalPages, 1),
          count: offers.length,
          offers,
        };
      }),
  );
}
