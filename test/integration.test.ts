import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { MockZangiaServer, type RecordedRequest } from "./helpers/mock-zangia.js";

const mock = new MockZangiaServer();
let baseUrl = "";
let tempDir = "";
let uploadDir = "";

before(async () => {
  baseUrl = await mock.start();
  tempDir = mkdtempSync(join(tmpdir(), "zangia-mcp-test-"));
  uploadDir = join(tempDir, "uploads");
  mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
});

after(async () => {
  await mock.stop();
  rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  mock.resetCv();
  mock.requests.length = 0;
  mock.tokens.clear();
  mock.loginCount = 0;
  mock.redirectSignin = false;
});

interface Session {
  client: Client;
  close: () => Promise<void>;
}

async function connect(env: Record<string, string>, sessionFile?: string): Promise<Session> {
  const file = sessionFile ?? join(tempDir, `session-${randomUUID()}.json`);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/src/index.js"],
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: tempDir,
      ZANGIA_API_BASE: baseUrl,
      ZANGIA_SESSION_FILE: file,
      ZANGIA_UPLOAD_DIR: uploadDir,
      ...env,
    },
  });
  const client = new Client({ name: "zangia-mcp-test", version: "1.0.0" });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

async function withClient<T>(env: Record<string, string>, fn: (client: Client) => Promise<T>): Promise<T> {
  const session = await connect(env);
  try {
    return await fn(session.client);
  } finally {
    await session.close();
  }
}

interface ToolCallOutput {
  isError: boolean;
  data: Record<string, unknown>;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolCallOutput> {
  const result = await client.callTool({ name, arguments: args });
  const textItem = result.content.find((item) => item.type === "text");
  const text = textItem && "text" in textItem ? textItem.text : "null";
  return {
    isError: result.isError === true,
    data: JSON.parse(text) as Record<string, unknown>,
  };
}

function requestsTo(method: string, path: string): RecordedRequest[] {
  return mock.requests.filter((request) => request.method === method && request.path === path);
}

const CREDS = { ZANGIA_USERNAME: "demo@example.com", ZANGIA_PASSWORD: "Secret123!" };

test("lists tools and serves public job/company/reference data without credentials", async () => {
  await withClient({}, async (client) => {
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 23);
    const names = new Set(tools.tools.map((tool) => tool.name));
    for (const expected of [
      "zangia_search_jobs",
      "zangia_get_job",
      "zangia_get_cv",
      "zangia_edit_cv",
      "zangia_job_fit",
      "zangia_apply_to_job",
      "zangia_account_overview",
      "zangia_search_alerts",
      "zangia_cv_import",
    ]) {
      assert.ok(names.has(expected), `missing tool ${expected}`);
    }

    const search = await call(client, "zangia_search_jobs", { search: "developer", limit: 2, locationIds: [25, 26] });
    assert.equal(search.isError, false);
    assert.equal(search.data.total, 1);
    const jobs = search.data.jobs as Array<Record<string, unknown>>;
    assert.equal(jobs[0]?.code, "mockjob1");
    assert.equal(jobs[0]?.url, "https://www.zangia.mn/job/mockjob1");
    const searchRequest = requestsTo("GET", "/job/public/list/search").at(-1);
    assert.equal(searchRequest?.query.search, "developer");
    assert.equal(searchRequest?.query.locationIds, "25,26");
    assert.equal(searchRequest?.query.limit, "2");

    const detail = await call(client, "zangia_get_job", { jobCode: "mockjob1" });
    assert.equal(detail.isError, false);
    assert.equal(detail.data.title, "Fullstack хөгжүүлэгч");
    assert.equal(detail.data.description, "Build web apps.\n\n- React\n- Node.js");
    assert.equal(detail.data.requirements, "3+ years experience");
    const detailRequest = requestsTo("GET", "/job/public/detail/mockjob1").at(-1);
    assert.equal(detailRequest?.query.trackView, "0");
    assert.equal(detailRequest?.headers.authorization, undefined);

    const missing = await call(client, "zangia_get_job", { jobCode: "missing" });
    assert.equal(missing.isError, true);
    assert.equal((missing.data.error as Record<string, unknown>).status, 404);

    const company = await call(client, "zangia_get_company", { alias: "mock-company" });
    assert.equal(company.isError, false);
    assert.equal(company.data.about, "We build mock things.");
    assert.equal((company.data.jobs as unknown[]).length, 1);

    const related = await call(client, "zangia_related_jobs", { mode: "related", jobCode: "mockjob1" });
    assert.equal(related.isError, false);
    assert.equal(related.data.count, 1);

    const locations = await call(client, "zangia_reference_data", { kind: "options", option: "location" });
    assert.equal(locations.isError, false);
    assert.equal(locations.data.count, 1);

    const skills = await call(client, "zangia_reference_data", { kind: "skills", search: "java", limit: 5 });
    assert.equal(skills.isError, false);
    const skillList = skills.data.skills as Array<Record<string, unknown>>;
    assert.equal(skillList[0]?.groupName, "computer");

    const account = await call(client, "zangia_account_overview");
    assert.equal(account.isError, true);
    assert.equal((account.data.error as Record<string, unknown>).code, "AUTH_REQUIRED");
    assert.match(String(account.data.hint), /ZANGIA_USERNAME/);
  });
});

test("stale ZANGIA_TOKEN falls back to anonymous access for public job details", async () => {
  await withClient({ ZANGIA_TOKEN: "stale-token" }, async (client) => {
    const detail = await call(client, "zangia_get_job", { jobCode: "mockjob1" });
    assert.equal(detail.isError, false);
    const requests = requestsTo("GET", "/job/public/detail/mockjob1");
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.headers.authorization, "Bearer stale-token");
    assert.equal(requests[1]?.headers.authorization, undefined);
  });
});

test("authenticated CV editing feeds job-fit analysis and guarded application", async () => {
  await withClient(CREDS, async (client) => {
    const account = await call(client, "zangia_account_overview");
    assert.equal(account.isError, false);
    const profile = account.data.profile as Record<string, unknown>;
    assert.equal(profile.id, 42);
    assert.equal(profile.email, "demo@example.com");
    assert.equal("token" in profile, false);
    assert.equal("old_token" in profile, false);

    const cv = await call(client, "zangia_get_cv");
    assert.equal(cv.isError, false);
    assert.equal(cv.data.hasCv, true);
    assert.deepEqual(cv.data.cvPercent, { mn: 30, en: 20 });

    const init = await call(client, "zangia_edit_cv", { action: "init", langId: 1 });
    assert.equal(init.isError, false);
    assert.deepEqual(requestsTo("POST", "/user/cv/create/cv").at(-1)?.body, { langId: 1, data: { langId: 1 } });

    const base = await call(client, "zangia_edit_cv", {
      action: "update",
      section: "base",
      langId: 1,
      data: {
        firstname: "Bat",
        lastname: "Dorj",
        birthdate: "1995-05-05",
        gender: 2,
        dlicenses: ["B", "C"],
        marriedStatus: 2,
        disabilities: [],
      },
    });
    assert.equal(base.isError, false);
    const baseBody = requestsTo("POST", "/user/cv/update/base").at(-1)?.body as Record<string, unknown>;
    assert.equal(baseBody.firstname, "Bat");
    assert.deepEqual(baseBody.dlicenses, ["B", "C"]);
    assert.equal(baseBody.marriedStatus, 2);

    const partialBase = await call(client, "zangia_edit_cv", {
      action: "update",
      section: "base",
      langId: 1,
      data: { firstname: "Bat-Erdene" },
    });
    assert.equal(partialBase.isError, false);
    const partialBaseBody = requestsTo("POST", "/user/cv/update/base").at(-1)?.body as Record<string, unknown>;
    assert.equal(partialBaseBody.firstname, "Bat-Erdene");
    assert.equal(partialBaseBody.lastname, "Dorj");
    assert.equal(partialBaseBody.birthdate, "1995-05-05");
    assert.deepEqual(partialBaseBody.dlicenses, ["B", "C"]);

    const partialContact = await call(client, "zangia_edit_cv", {
      action: "update",
      section: "contact",
      langId: 1,
      data: { headline: "Security engineer" },
    });
    assert.equal(partialContact.isError, false);
    const contactBody = requestsTo("POST", "/user/cv/update/contact").at(-1)?.body as Record<string, unknown>;
    assert.equal(contactBody.headline, "Security engineer");
    assert.equal(contactBody.email, "demo@example.com");

    const targets = await call(client, "zangia_edit_cv", {
      action: "update",
      section: "target_position",
      langId: 1,
      data: [{ branchId: 20, positionId: 1982 }],
    });
    assert.equal(targets.isError, false);
    assert.deepEqual(requestsTo("POST", "/user/cv/update/target_position").at(-1)?.body, [{ branchId: 20, positionId: 1982 }]);

    const skillOne = await call(client, "zangia_edit_cv", {
      action: "create",
      section: "skill",
      langId: 1,
      data: { skillGroup: 3, skillId: 704, title: "Javascript" },
    });
    assert.equal(skillOne.isError, false);
    const skillBody = requestsTo("POST", "/user/cv/create/skill").at(-1)?.body as Record<string, unknown>;
    assert.equal(skillBody.langId, "percent");
    assert.deepEqual(skillBody.data, [{ skillGroup: 3, skillId: 704, rateId: 0, title: "Javascript" }]);

    const fitOne = await call(client, "zangia_job_fit", { jobCode: "mockjob1", langId: 1, action: "analyze" });
    assert.equal(fitOne.isError, false);
    assert.equal(fitOne.data.cvApplyReady, false);
    assert.equal(fitOne.data.canApply, false);
    const matchedOne = fitOne.data.matchedSkills as Array<Record<string, unknown>>;
    const missingOne = fitOne.data.missingSkills as Array<Record<string, unknown>>;
    assert.deepEqual(matchedOne.map((skill) => skill.id), [704]);
    assert.deepEqual(missingOne.map((skill) => skill.id), [705]);
    const compatibility = fitOne.data.serverCompatibility as Record<string, unknown>;
    assert.equal(compatibility.score, 80);
    assert.equal(fitOne.data.compatibilityScore, 80);
    assert.match((fitOne.data.nextSteps as string[]).join(" "), /60%/);

    const blocked = await call(client, "zangia_apply_to_job", { jobCode: "mockjob1" });
    assert.equal(blocked.isError, false);
    assert.equal(blocked.data.applied, false);
    assert.equal(blocked.data.reason, "cv_incomplete");
    assert.equal(requestsTo("POST", "/applicants/send/1254262").length, 0);

    const skillTwo = await call(client, "zangia_edit_cv", {
      action: "create",
      section: "skill",
      langId: 1,
      data: [{ skillGroup: 3, skillId: 705, title: "SQL" }],
    });
    assert.equal(skillTwo.isError, false);
    mock.setCvPercent(75, 20);

    const fitTwo = await call(client, "zangia_job_fit", { jobCode: "mockjob1", langId: 1, action: "analyze" });
    assert.equal(fitTwo.isError, false);
    assert.equal(fitTwo.data.cvApplyReady, true);
    assert.equal(fitTwo.data.canApply, true);
    assert.deepEqual(fitTwo.data.missingSkills, []);
    assert.match((fitTwo.data.nextSteps as string[]).join(" "), /zangia_apply_to_job/);

    const applied = await call(client, "zangia_apply_to_job", { jobCode: "mockjob1" });
    assert.equal(applied.isError, false);
    assert.equal(applied.data.applied, true);
    const sendRequests = requestsTo("POST", "/applicants/send/1254262");
    assert.equal(sendRequests.length, 1);
    assert.match(String(sendRequests[0]?.headers.authorization), /^Bearer token-/);
    assert.equal(mock.applied, true);

    const again = await call(client, "zangia_apply_to_job", { jobCode: "mockjob1" });
    assert.equal(again.isError, false);
    assert.equal(again.data.applied, false);
    assert.equal(again.data.reason, "already_applied");
    assert.equal(requestsTo("POST", "/applicants/send/1254262").length, 1);

    const insight = await call(client, "zangia_job_insight", { jobCode: "mockjob1" });
    assert.equal(insight.isError, false);
    assert.equal(insight.data.companyId, 4269);
    const insightRequest = requestsTo("GET", "/applicants/insight-data/1254262").at(-1);
    assert.equal(insightRequest?.headers["company-id"], "4269");

    const check = await call(client, "zangia_job_fit", { jobCode: "mockjob1", langId: 2, action: "check" });
    assert.equal(check.isError, false);
    assert.equal((check.data.compatibility as Record<string, unknown>).lang_id, 2);
    assert.equal(requestsTo("POST", "/job/public/check-skill-compatibility").at(-1)?.body instanceof Object, true);

    const cached = await call(client, "zangia_job_fit", { jobCode: "mockjob1", action: "get" });
    assert.equal(cached.isError, false);
    assert.equal((cached.data.compatibility as Record<string, unknown>).score, 80);
  });
});

test("caches the session with 0600 permissions and transparently re-logins on 401", async () => {
  const sessionFile = join(tempDir, `session-${randomUUID()}.json`);
  const session = await connect(CREDS, sessionFile);
  try {
    const first = await call(session.client, "zangia_account_overview");
    assert.equal(first.isError, false);
    assert.equal(mock.loginCount, 1);
    assert.equal(statSync(sessionFile).mode & 0o777, 0o600);

    // account_overview fires /user/summary and /user/dashboard-stats concurrently; both
    // get 401 and must share one re-login instead of racing.
    mock.expireTokens();
    const afterConcurrentExpiry = await call(session.client, "zangia_account_overview");
    assert.equal(afterConcurrentExpiry.isError, false);
    assert.equal(mock.loginCount, 2);
    assert.equal(requestsTo("GET", "/user/summary").length, 2);
    assert.equal(requestsTo("GET", "/user/dashboard-stats").length, 2);

    mock.expireTokens();
    const afterExpiry = await call(session.client, "zangia_get_cv");
    assert.equal(afterExpiry.isError, false);
    assert.equal(mock.loginCount, 3);
    assert.equal(requestsTo("GET", "/user/cv/detail").length, 2);

    mock.expireTokens();
    const jobAfterExpiry = await call(session.client, "zangia_get_job", { jobCode: "mockjob1" });
    assert.equal(jobAfterExpiry.isError, false);
    assert.equal(mock.loginCount, 4);
    const jobRequests = requestsTo("GET", "/job/public/detail/mockjob1");
    assert.equal(jobRequests.length, 2);
    assert.equal(jobRequests[1]?.headers.authorization, "Bearer token-4");
  } finally {
    await session.close();
  }

  const second = await connect(CREDS, sessionFile);
  try {
    const cached = await call(second.client, "zangia_account_overview");
    assert.equal(cached.isError, false);
    assert.equal(mock.loginCount, 4);
  } finally {
    await second.close();
  }

  // A cached token must not authenticate a different configured username.
  const third = await connect(
    { ZANGIA_USERNAME: "other@example.com", ZANGIA_PASSWORD: "Secret123!" },
    sessionFile,
  );
  try {
    const wrongAccount = await call(third.client, "zangia_account_overview");
    assert.equal(wrongAccount.isError, true);
    assert.equal((wrongAccount.data.error as Record<string, unknown>).status, 404);
    const signin = requestsTo("POST", "/auth/signin").at(-1);
    assert.equal((signin?.body as Record<string, unknown>).username, "other@example.com");
  } finally {
    await third.close();
  }
});

test("handles training certificates, picture upload, CV import, AI helpers, and visibility", async () => {
  const certPath = join(uploadDir, "cert.pdf");
  const imagePath = join(uploadDir, "avatar.png");
  const cvPath = join(uploadDir, "resume.docx");
  writeFileSync(certPath, "%PDF-1.4 mock certificate");
  writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  writeFileSync(cvPath, "PK\u0003\u0004 mock docx");

  await withClient(CREDS, async (client) => {
    const created = await call(client, "zangia_edit_cv", {
      action: "create",
      section: "training",
      langId: 1,
      data: { title: "Node.js course", tcenter: "Zangia Academy", descr: "Backend", startDate: "2025-01-01", endDate: "2025-02-01" },
      certificatePath: "cert.pdf",
    });
    assert.equal(created.isError, false);
    assert.equal(created.data.certificateUploaded, true);
    const trainingId = created.data.trainingId as number;
    assert.ok(Number.isInteger(trainingId) && trainingId > 0);
    const trainingRequests = requestsTo("POST", "/user/cv/training-certificate");
    assert.equal(trainingRequests.length, 2);
    assert.equal((trainingRequests[0]?.body as Record<string, unknown>).id, undefined);
    assert.equal((trainingRequests[1]?.body as Record<string, unknown>).id, String(trainingId));
    assert.equal((trainingRequests[1]?.body as Record<string, unknown>).attachFile, `stored-certificate-${trainingId}`);
    const upload = requestsTo("POST", "/upload").at(-1)?.body as Record<string, unknown>;
    assert.equal(upload.key, "certificate");
    assert.equal(upload.id, String(trainingId));
    assert.equal(upload.bind, "0");
    assert.equal((upload.file as Record<string, unknown>).filename, "cert.pdf");

    const updated = await call(client, "zangia_edit_cv", {
      action: "update",
      section: "training",
      id: trainingId,
      langId: 1,
      data: { title: "Node.js course", tcenter: "Zangia Academy", startDate: "2025-01-01", endDate: null },
      removeCertificate: true,
    });
    assert.equal(updated.isError, false);
    const updatedTraining = (updated.data.result as Record<string, unknown>).training as Array<Record<string, unknown>>;
    assert.equal(updatedTraining[0]?.attachFile, undefined);
    assert.equal((requestsTo("POST", "/user/cv/training-certificate").at(-1)?.body as Record<string, unknown>).deleteCert, "true");

    const deleted = await call(client, "zangia_edit_cv", { action: "delete", section: "training", id: trainingId, langId: 1 });
    assert.equal(deleted.isError, false);
    assert.deepEqual((deleted.data.result as Record<string, unknown>).training, []);
    assert.deepEqual(requestsTo("POST", "/user/cv/delete/training").at(-1)?.body, { id: trainingId });

    const picture = await call(client, "zangia_cv_upload_picture", { filePath: imagePath });
    assert.equal(picture.isError, false);
    assert.equal(picture.data.stored, "stored-user-42");
    const pictureUpload = requestsTo("POST", "/upload").at(-1)?.body as Record<string, unknown>;
    assert.equal(pictureUpload.key, "user");
    assert.equal(pictureUpload.id, "42");
    assert.equal((pictureUpload.file as Record<string, unknown>).filename, "avatar.png");
    assert.equal(mock.cv.picture, "stored-user-42");

    const imported = await call(client, "zangia_cv_import", { filePath: "resume.docx", langId: 2 });
    assert.equal(imported.isError, false);
    assert.equal(imported.data.imported, true);
    const importRequest = requestsTo("POST", "/cv/ai/upload").at(-1)?.body as Record<string, unknown>;
    assert.equal(importRequest.lang_id, "2");
    assert.equal((importRequest.files as Record<string, unknown>).filename, "resume.docx");

    const usage = await call(client, "zangia_cv_ai", { action: "usage" });
    assert.equal(usage.isError, false);
    assert.deepEqual((usage.data.usage as Record<string, unknown>).aiSuggest, { total: 1, avialable: 0 });

    const about = await call(client, "zangia_cv_ai", { action: "generate_about", langId: 1 });
    assert.equal(about.isError, false);
    assert.equal(about.data.aboutMe, "AI generated about me");
    assert.equal(requestsTo("GET", "/cv/ai/about").at(-1)?.query.lang, "1");

    const suggest = await call(client, "zangia_cv_ai", { action: "suggest", langId: 2 });
    assert.equal(suggest.isError, false);
    assert.equal(suggest.data.critique, "Add measurable results.");

    const career = await call(client, "zangia_cv_ai", { action: "career", langId: 1 });
    assert.equal(career.isError, false);
    assert.deepEqual((career.data.career as Record<string, unknown>).plan, ["Learn SQL"]);

    const visibility = await call(client, "zangia_cv_visibility", { kind: "testly", id: 5, isVisible: false });
    assert.equal(visibility.isError, false);
    assert.deepEqual(requestsTo("POST", "/user/cv/visible-testly").at(-1)?.body, { id: 5, isVisible: false });
  });
});

test("supports saved jobs, alerts, follows, offers, transactions, contact change, and password change", async () => {
  await withClient(CREDS, async (client) => {
    const saved = await call(client, "zangia_saved_jobs", { action: "list", limit: 5 });
    assert.equal(saved.isError, false);
    assert.equal(saved.data.count, 1);
    assert.equal((saved.data.jobs as Array<Record<string, unknown>>)[0]?.code, "mockjob1");

    const savedIds = await call(client, "zangia_saved_jobs", { action: "ids" });
    assert.equal(savedIds.isError, false);
    assert.deepEqual(savedIds.data.jobIds, [1254262]);

    const toggle = await call(client, "zangia_saved_jobs", { action: "toggle", jobCode: "mockjob1" });
    assert.equal(toggle.isError, false);
    assert.equal(requestsTo("POST", "/user/job/save/1254262").length, 1);

    const alerts = await call(client, "zangia_search_alerts", { action: "list" });
    assert.equal(alerts.isError, false);
    assert.equal(alerts.data.count, 1);

    const check = await call(client, "zangia_search_alerts", {
      action: "check",
      search: "developer",
      locationIds: [25, 26],
      type: "all",
    });
    assert.equal(check.isError, false);
    assert.equal((check.data.check as Record<string, unknown>).eligible, true);
    assert.equal(requestsTo("GET", "/search-alerts/check").at(-1)?.query.locationIds, "25,26");

    const created = await call(client, "zangia_search_alerts", {
      action: "create",
      search: "developer",
      locationIds: [25],
      salaryMin: 1000000,
    });
    assert.equal(created.isError, false);
    assert.equal((created.data.created as Record<string, unknown>).id, 8);
    assert.deepEqual(requestsTo("POST", "/search-alerts").at(-1)?.body, {
      search: "developer",
      locationIds: "25",
      salaryMin: "1000000",
    });

    const paused = await call(client, "zangia_search_alerts", { action: "set_active", alertId: 7, active: false });
    assert.equal(paused.isError, false);
    assert.deepEqual(requestsTo("PATCH", "/search-alerts/7").at(-1)?.body, { active: false });

    const unsubscribed = await call(client, "zangia_search_alerts", { action: "unsubscribe", token: "unsub-token" });
    assert.equal(unsubscribed.isError, false);
    assert.deepEqual(requestsTo("POST", "/search-alerts/unsubscribe").at(-1)?.body, { token: "unsub-token" });

    const followed = await call(client, "zangia_company_follow", { action: "toggle", company: "mock-company" });
    assert.equal(followed.isError, false);
    assert.equal(followed.data.followed, true);
    assert.equal(followed.data.companyId, "4269");
    assert.equal(requestsTo("POST", "/company/public/follow/4269").length, 1);

    const followedList = await call(client, "zangia_company_follow", { action: "list" });
    assert.equal(followedList.isError, false);
    assert.equal((followedList.data.companies as Array<Record<string, unknown>>)[0]?.alias, "mock-company");
    const followedIds = await call(client, "zangia_company_follow", { action: "ids" });
    assert.deepEqual(followedIds.data.companyIds, [4269]);

    const offers = await call(client, "zangia_cv_offers", { action: "offers" });
    assert.equal(offers.isError, false);
    assert.equal((offers.data.offers as Array<Record<string, unknown>>)[0]?.id, 5);
    const responded = await call(client, "zangia_cv_offers", { action: "respond", offerId: 5, status: 2 });
    assert.equal(responded.isError, false);
    assert.equal((responded.data.result as Record<string, unknown>).accepted, true);
    assert.deepEqual(requestsTo("POST", "/user/cv/cv-offers-accept").at(-1)?.body, { offerId: 5, status: 2 });
    const viewed = await call(client, "zangia_cv_offers", { action: "viewed" });
    assert.equal(viewed.isError, false);
    assert.equal(viewed.data.count, 1);

    const transactions = await call(client, "zangia_transactions", { action: "list" });
    assert.equal(transactions.isError, false);
    const transaction = await call(client, "zangia_transactions", { action: "detail", transactionId: 1 });
    assert.equal(transaction.isError, false);
    assert.equal((transaction.data.transaction as Record<string, unknown>).id, 1);
    const report = await call(client, "zangia_transactions", { action: "zangia_plus_report" });
    assert.equal(report.isError, false);
    assert.equal((report.data.report as Record<string, unknown>).active, false);

    const sent = await call(client, "zangia_update_contact", { action: "send_otp", type: "email", value: "new@example.com" });
    assert.equal(sent.isError, false);
    assert.equal(sent.data.sent, true);
    assert.deepEqual(requestsTo("POST", "/user/contact-change/send-otp").at(-1)?.body, { email: "new@example.com" });

    const badCode = await call(client, "zangia_update_contact", {
      action: "verify_otp",
      type: "email",
      value: "new@example.com",
      code: "000000",
    });
    assert.equal(badCode.isError, false);
    assert.equal(badCode.data.verified, false);
    const conflict = await call(client, "zangia_update_contact", {
      action: "verify_otp",
      type: "email",
      value: "new@example.com",
      code: "123457",
    });
    assert.equal(conflict.isError, false);
    assert.equal(conflict.data.verified, true);
    const conflictUser = conflict.data.conflictUser as Record<string, unknown>;
    assert.equal(conflictUser.id, 7);
    assert.equal("token" in conflictUser, false);
    assert.equal("old_token" in conflictUser, false);
    assert.match(String(conflict.data.warning), /transfer/);

    const goodCode = await call(client, "zangia_update_contact", {
      action: "verify_otp",
      type: "email",
      value: "new@example.com",
      code: "123456",
    });
    assert.equal(goodCode.data.verified, true);
    const confirmed = await call(client, "zangia_update_contact", { action: "confirm", type: "email", value: "new@example.com" });
    assert.equal(confirmed.isError, false);
    assert.equal(confirmed.data.confirmed, true);
    assert.match(String(confirmed.data.note), /ZANGIA_USERNAME/);

    const changed = await call(client, "zangia_change_password", {
      currentPassword: "Secret123!",
      newPassword: "NewSecret1!",
      confirmPassword: "NewSecret1!",
    });
    assert.equal(changed.isError, false);
    assert.equal(changed.data.changed, true);
    assert.deepEqual(requestsTo("POST", "/auth/change-password").at(-1)?.body, {
      currentPassword: "Secret123!",
      newPassword: "NewSecret1!",
      confirmPassword: "NewSecret1!",
    });

    const afterPassword = await call(client, "zangia_account_overview");
    assert.equal(afterPassword.isError, true);
    assert.equal((afterPassword.data.error as Record<string, unknown>).code, "AUTH_REQUIRED");
    assert.match(String(afterPassword.data.hint), /ZANGIA_PASSWORD/);
  });
});

test("returns actionable errors for invalid inputs and bad credentials", async () => {
  await withClient(CREDS, async (client) => {
    const missingSection = await call(client, "zangia_edit_cv", { action: "create", langId: 1, data: {} });
    assert.equal(missingSection.isError, true);
    assert.equal((missingSection.data.error as Record<string, unknown>).code, "INVALID_INPUT");

    const missingId = await call(client, "zangia_edit_cv", {
      action: "update",
      section: "education",
      langId: 1,
      data: { levelId: 1, countryId: 1, school: "X", startYear: 2014, endYear: 2018 },
    });
    assert.equal(missingId.isError, true);
    assert.match(String((missingId.data.error as Record<string, unknown>).message), /id is required/);

    const missingEndYear = await call(client, "zangia_edit_cv", {
      action: "create",
      section: "education",
      langId: 1,
      data: { levelId: 1, countryId: 1, school: "X", startYear: 2014 },
    });
    assert.equal(missingEndYear.isError, true);
    assert.match(String((missingEndYear.data.error as Record<string, unknown>).message), /endYear/);

    const singletonCreate = await call(client, "zangia_edit_cv", {
      action: "create",
      section: "base",
      langId: 1,
      data: { firstname: "A", lastname: "B", birthdate: "1990-01-01" },
    });
    assert.equal(singletonCreate.isError, true);
    assert.match(String((singletonCreate.data.error as Record<string, unknown>).message), /action='update'/);

    const badPhone = await call(client, "zangia_update_contact", { action: "send_otp", type: "phone", value: "12345" });
    assert.equal(badPhone.isError, true);
    assert.match(String((badPhone.data.error as Record<string, unknown>).message), /8-digit/);

    const weakPassword = await call(client, "zangia_change_password", {
      currentPassword: "Secret123!",
      newPassword: "weak",
      confirmPassword: "weak",
    });
    assert.equal(weakPassword.isError, true);
    assert.match(String((weakPassword.data.error as Record<string, unknown>).message), /8-20 characters/);

    const mismatch = await call(client, "zangia_change_password", {
      currentPassword: "Secret123!",
      newPassword: "NewSecret1!",
      confirmPassword: "Different1!",
    });
    assert.equal(mismatch.isError, true);
    assert.match(String((mismatch.data.error as Record<string, unknown>).message), /do not match/);

    const missingOption = await call(client, "zangia_reference_data", { kind: "options" });
    assert.equal(missingOption.isError, true);
    assert.equal((missingOption.data.error as Record<string, unknown>).code, "INVALID_INPUT");

    const thinAlert = await call(client, "zangia_search_alerts", { action: "create", search: "only one filter" });
    assert.equal(thinAlert.isError, true);
    assert.match(String((thinAlert.data.error as Record<string, unknown>).message), /at least two filter groups/);

    const missingFile = await call(client, "zangia_cv_upload_picture", { filePath: "nope.png" });
    assert.equal(missingFile.isError, true);
    assert.match(String((missingFile.data.error as Record<string, unknown>).message), /not found in the allowed upload directory/);

    const outsidePath = join(tempDir, "outside.pdf");
    writeFileSync(outsidePath, "%PDF-1.4 outside");
    const outsideUpload = await call(client, "zangia_cv_import", { filePath: outsidePath });
    assert.equal(outsideUpload.isError, true);
    assert.match(String((outsideUpload.data.error as Record<string, unknown>).message), /inside the allowed upload directory/);
    assert.equal(requestsTo("POST", "/cv/ai/upload").length, 0);

    const linkPath = join(uploadDir, "link.pdf");
    symlinkSync(outsidePath, linkPath);
    const symlinkUpload = await call(client, "zangia_cv_import", { filePath: "link.pdf" });
    assert.equal(symlinkUpload.isError, true);
    assert.match(String((symlinkUpload.data.error as Record<string, unknown>).message), /must not be a symlink/);

    const unknownJob = await call(client, "zangia_apply_to_job", { jobCode: "unknown" });
    assert.equal(unknownJob.isError, true);
    const unknownJobError = unknownJob.data.error as Record<string, unknown>;
    assert.equal(unknownJobError.status, 404);
    assert.equal("details" in unknownJobError, false);

    mock.cv.has = { mn: false, en: false };
    const noCv = await call(client, "zangia_get_cv");
    assert.equal(noCv.isError, false);
    assert.equal(noCv.data.hasCv, false);
    assert.equal(noCv.data.cv, null);
    assert.match(String(noCv.data.note), /action='init'/);

    const noCvFit = await call(client, "zangia_job_fit", { jobCode: "mockjob1", action: "analyze" });
    assert.equal(noCvFit.isError, false);
    assert.equal(noCvFit.data.hasCv, false);
    assert.equal(noCvFit.data.canApply, false);
    assert.match((noCvFit.data.nextSteps as string[]).join(" "), /action='init'/);

    const noCvApply = await call(client, "zangia_apply_to_job", { jobCode: "mockjob1" });
    assert.equal(noCvApply.isError, false);
    assert.equal(noCvApply.data.applied, false);
    assert.equal(noCvApply.data.reason, "cv_missing");
    assert.equal(requestsTo("POST", "/applicants/send/1254262").length, 0);
  });

  await withClient({ ZANGIA_USERNAME: "demo@example.com", ZANGIA_PASSWORD: "wrong-password" }, async (client) => {
    const result = await call(client, "zangia_account_overview");
    assert.equal(result.isError, true);
    const error = result.data.error as Record<string, unknown>;
    assert.equal(error.status, 404);
    assert.equal("details" in error, false);
    assert.match(String(error.message), /нэр эсвэл нууц үг буруу/);
  });

  // Redirects on login must not be followed with the password/credentials.
  await withClient(CREDS, async (client) => {
    mock.redirectSignin = true;
    const result = await call(client, "zangia_account_overview");
    assert.equal(result.isError, true);
    assert.equal((result.data.error as Record<string, unknown>).code, "NETWORK_ERROR");
    assert.equal(requestsTo("POST", "/leak").length, 0);
  });
});
