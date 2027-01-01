import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

interface MockJob {
  id: string;
  code: string;
  title: string;
  isActive: boolean;
  isArchive: boolean;
  skills: Array<{ id: number; name_mn: string; name_en: string; cat_id: number }>;
  company: { id: string; name: string; alias: string; branch: string; logo: string; website: string; facebook: string; followerCount: number; jobCount: number };
  [key: string]: unknown;
}

export class MockZangiaServer {
  readonly requests: RecordedRequest[] = [];
  readonly username = "demo@example.com";
  readonly password = "Secret123!";
  loginCount = 0;
  tokens = new Set<string>();
  cv: Record<string, unknown> = {};
  applied = false;
  nextId = 1000;
  baseUrl = "";
  redirectSignin = false;

  private server = createServer((req, res) => {
    void this.handle(req, res);
  });

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}/api`;
    this.resetCv();
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  expireTokens(): void {
    this.tokens.clear();
  }

  setCvPercent(mn: number, en: number): void {
    this.cv.cvPercent = { mn, en };
  }

  resetCv(): void {
    this.applied = false;
    this.nextId = 1000;
    this.cv = {
      id: 9001,
      has: { mn: true, en: true },
      firstname: { mn: "Тест", en: "Test" },
      lastname: { mn: "Хэрэглэгч", en: "User" },
      birthdate: "1995-05-05",
      gender: 2,
      phone: 99112233,
      email: "demo@example.com",
      about: { mn: "Туршлагатай хөгжүүлэгч", en: "Experienced developer" },
      targetPositions: [],
      salary: { wantedSalary: 0, timeType: 0 },
      status: 1,
      education: [],
      experience: [],
      skills: [],
      awards: [],
      attachments: [],
      exams: [],
      internships: [],
      training: [],
      course: [],
      testly: [],
      cvPercent: { mn: 30, en: 20 },
    };
  }

  private job(): MockJob {
    return {
      id: "1254262",
      code: "mockjob1",
      title: "Fullstack хөгжүүлэгч",
      mlevel: 2,
      isFeatured: 0,
      forHbi: 0,
      changeable: 0,
      sortTime: 1797386787,
      cvCnt: 12,
      lat: 47.9,
      lng: 106.9,
      salary: { id: 8, phrase: "3,000,000-3,500,000", min: 3000000, max: 3500000 },
      location: "Хан-Уул дүүрэг",
      address: "Mock address",
      isEnglish: 0,
      isActive: true,
      isArchive: false,
      isApplicant: this.applied,
      description: "<p>Build <b>web</b> apps.</p><ul><li>React</li><li>Node.js</li></ul>",
      requirements: "<p>3+ years experience</p>",
      additional: "<p>Bonus</p>",
      skills: [
        { id: 704, name_mn: "Javascript", name_en: "Javascript", cat_id: 3 },
        { id: 705, name_mn: "SQL", name_en: "SQL", cat_id: 3 },
      ],
      benefits: [{ id: 1, name_mn: "Даатгал", name_en: "Insurance", cat_id: 1 }],
      branch: { id: 20, name_mn: "Мэдээллийн технологи", name_en: "IT" },
      jobLevel: { id: 4, name_mn: "Мэргэжилтэн", name_en: "Specialist" },
      timetype: { id: 1, name_mn: "Бүтэн цагийн", name_en: "Full-time" },
      timeSalary: 0,
      time: 1797386787,
      applies: 12,
      mentorshipProgram: null,
      company: {
        id: "4269",
        name: "Mock Company",
        alias: "mock-company",
        branch: "IT",
        logo: "",
        website: "",
        facebook: "",
        followerCount: 10,
        jobCount: 1,
      },
    };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const query: Record<string, string> = {};
    for (const [key, value] of url.searchParams.entries()) query[key] = value;
    const raw = await readBody(req);
    const contentType = String(req.headers["content-type"] ?? "");
    let body: unknown = undefined;
    if (raw.length > 0 && contentType.includes("application/json")) {
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        body = raw.toString("utf8");
      }
    } else if (raw.length > 0 && contentType.includes("multipart/form-data")) {
      body = await parseForm(raw, contentType);
    } else if (raw.length > 0) {
      body = raw.toString("utf8");
    }

    const path = url.pathname.replace(/^\/api/, "") || "/";
    this.requests.push({ method: req.method ?? "GET", path, query, headers: req.headers, body });

    const send = (status: number, data: unknown): void => {
      const text = JSON.stringify(data);
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(text);
    };
    const unauthorized = (): void =>
      send(401, {
        statusCode: 401,
        message: "Нэвтрэх эрх хүчингүй эсвэл хугацаа дууссан",
        error: "Unauthorized",
        code: "TOKEN_INVALID",
      });
    const authed = (): boolean => {
      const header = req.headers.authorization;
      const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
      if (!token || !this.tokens.has(token)) {
        unauthorized();
        return false;
      }
      return true;
    };
    const hasAnyAuthHeader = Boolean(req.headers.authorization);
    const optionalAuthed = (): boolean => {
      const header = req.headers.authorization;
      const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
      return Boolean(token && this.tokens.has(token));
    };
    const method = req.method ?? "GET";
    const segments = path.split("/").filter(Boolean);

    // ---- Auth ----
    if (path === "/leak") {
      send(200, { data: { token: "leaked" } });
      return;
    }
    if (method === "POST" && path === "/auth/signin") {
      if (this.redirectSignin) {
        res.writeHead(307, { Location: `${this.baseUrl}/leak` });
        res.end();
        return;
      }
      const payload = (body ?? {}) as Record<string, unknown>;
      if (payload.username !== this.username || payload.password !== this.password || payload.type !== "user") {
        send(404, { message: "Хэрэглэгчийн нэвтрэх нэр эсвэл нууц үг буруу байна.", error: "Not Found", statusCode: 404 });
        return;
      }
      const token = `token-${++this.loginCount}`;
      this.tokens.add(token);
      send(200, { data: { token } });
      return;
    }
    if (method === "POST" && path === "/auth/change-password") {
      if (!authed()) return;
      send(200, { data: { changed: true } });
      return;
    }

    // ---- Public jobs ----
    if (method === "GET" && path === "/job/public/list/search") {
      send(200, { data: [this.job()], page: Number(query.page ?? 1), limit: Number(query.limit ?? 10), total: 1, totalPages: 1 });
      return;
    }
    if (method === "GET" && segments[0] === "job" && segments[1] === "public" && segments[2] === "detail") {
      const code = decodeURIComponent(segments[3] ?? "");
      if (code !== "mockjob1") {
        send(404, { message: "ES Job not found", error: "Not Found", statusCode: 404 });
        return;
      }
      if (hasAnyAuthHeader && !optionalAuthed()) {
        unauthorized();
        return;
      }
      send(200, { data: this.job() });
      return;
    }
    if (method === "GET" && segments[0] === "job" && segments[1] === "public" && segments[2] === "related") {
      send(200, { data: [this.job()] });
      return;
    }
    if (method === "GET" && path === "/job/public/suggested") {
      if (!authed()) return;
      send(200, { data: [this.job()] });
      return;
    }
    if (method === "POST" && path === "/job/public/check-skill-compatibility") {
      if (!authed()) return;
      send(200, { data: { score: 80, job_id: (body as Record<string, unknown>)?.job_id, lang_id: (body as Record<string, unknown>)?.lang_id } });
      return;
    }
    if (method === "GET" && path === "/job/public/get-skill-compatibility") {
      if (!authed()) return;
      send(200, { data: { score: 80, job_id: query.job_id } });
      return;
    }
    if (method === "POST" && segments[0] === "applicants" && segments[1] === "send") {
      if (!authed()) return;
      const percent = this.cv.cvPercent as { mn?: number; en?: number };
      if (!((percent.mn ?? 0) >= 60 || (percent.en ?? 0) >= 60)) {
        send(400, { message: "CV completeness must be at least 60%", statusCode: 400 });
        return;
      }
      this.applied = true;
      send(200, { data: true });
      return;
    }
    if (method === "GET" && segments[0] === "applicants" && segments[1] === "insight-data") {
      if (!authed()) return;
      if (!req.headers["company-id"]) {
        send(400, { message: "company-id header is required" });
        return;
      }
      send(200, { data: { salaryInsight: { min: 3000000, max: 3500000 }, applicants: 12 } });
      return;
    }

    // ---- Companies ----
    if (method === "GET" && path === "/company/public/list") {
      send(200, {
        data: [
          {
            id: "4269",
            name: "Mock Company",
            alias: "mock-company",
            branch: "IT",
            followerCount: 10,
            jobCount: 1,
            mlevel: 2,
            since: 1461769200,
          },
        ],
        total: 1,
        page: 1,
        limit: Number(query.limit ?? 10),
        totalPages: 1,
      });
      return;
    }
    if (method === "GET" && segments[0] === "company" && segments[1] === "public" && segments[2] === "detail") {
      if (segments[3] !== "mock-company") {
        send(404, { message: "Company not found", statusCode: 404 });
        return;
      }
      send(200, {
        data: {
          id: "4269",
          name: "Mock Company",
          nameIn: "Mock Company LLC",
          alias: "mock-company",
          about: "<p>We build mock things.</p>",
          vision: "<p>Vision</p>",
          mission: "<p>Mission</p>",
          slogan: "",
          valuable: "",
          branch: { id: 20, name_mn: "IT", name_en: "IT" },
          location: "Улаанбаатар",
          address: "Mock address",
          registerNum: "1234567",
          founded_year: "2020",
          staffs_cnt: 10,
          website: "https://example.com",
          facebook: "",
          instagram: "",
          youtube: "",
          twitter: "",
          membership: "Мөнгөн",
          active: 1,
          since: 1461769200,
          followerCount: 10,
          jobCount: 1,
        },
      });
      return;
    }
    if (method === "GET" && segments[0] === "job" && segments[1] === "public" && segments[2] === "list" && segments[3] === "company") {
      send(200, { data: [this.job()] });
      return;
    }
    if (method === "GET" && path === "/company/public/followed") {
      if (!authed()) return;
      send(200, { data: [{ id: "4269", name: "Mock Company", alias: "mock-company", branch: "IT", followerCount: 10, jobCount: 1 }], total: 1, page: 1, limit: 10, totalPages: 1 });
      return;
    }
    if (method === "GET" && path === "/company/public/followed-ids") {
      if (!authed()) return;
      send(200, { data: [4269] });
      return;
    }
    if (method === "POST" && segments[0] === "company" && segments[1] === "public" && segments[2] === "follow") {
      if (!authed()) return;
      send(200, { data: { followed: true } });
      return;
    }

    // ---- Reference data ----
    if (method === "GET" && path === "/data/option") {
      send(200, [{ id: 1, name_mn: "Улаанбаатар хот", name_en: "Ulaanbaatar city", children: [{ id: 25, name_mn: "Баянгол дүүрэг", name_en: "Bayangol district" }] }]);
      return;
    }
    if (method === "GET" && path === "/data/cv_skills") {
      send(200, { data: [{ id: 704, name_mn: "Javascript", name_en: "Javascript", users: 10, groupId: 3 }], total: 1, page: 1, limit: 20, totalPages: 1 });
      return;
    }
    if (method === "GET" && path === "/data/cv_companies") {
      send(200, { data: [{ id: 1, name_mn: "Mock Company", name_en: "Mock Company", companyId: 4269 }], total: 1, page: 1, limit: 20, totalPages: 1 });
      return;
    }
    if (method === "GET" && path === "/data/cv_schools") {
      send(200, { data: [{ id: 23, name_mn: "Монгол Дээд Сургууль", name_en: "Mongolia Institute", companyId: 0 }], total: 1, page: 1, limit: 20, totalPages: 1 });
      return;
    }
    if (method === "GET" && path === "/data/professions") {
      send(200, [{ id: 1982, name_mn: "Backend хөгжүүлэгч", name_en: "Backend Developer" }]);
      return;
    }
    if (method === "GET" && path === "/data/search-professions") {
      send(200, { data: [{ id: 1982, name_mn: "Backend хөгжүүлэгч", name_en: "Backend Developer" }], total: 1, page: 1, limit: 20, totalPages: 1 });
      return;
    }
    if (method === "GET" && path === "/job/public/professions") {
      send(200, { data: [{ id: 1982, name_mn: "Backend хөгжүүлэгч", name_en: "Backend Developer" }] });
      return;
    }
    if (method === "GET" && path === "/job/public/homesearch") {
      send(200, ["Backend Developer"]);
      return;
    }

    // ---- Account ----
    if (method === "GET" && path === "/user") {
      if (!authed()) return;
      send(200, {
        data: {
          id: 42,
          firstname: "Test",
          lastname: "User",
          email: this.username,
          phone: "99112233",
          hasZangiaPlus: 0,
          avatar: "",
          token: "must-not-leak",
          old_token: "must-not-leak-either",
        },
      });
      return;
    }
    if (method === "GET" && path === "/user/summary") {
      if (!authed()) return;
      send(200, { data: { cvPercent: 30, balance: 0 } });
      return;
    }
    if (method === "GET" && path === "/user/dashboard-stats") {
      if (!authed()) return;
      send(200, { data: { savedCount: 0, sentCount: 0 } });
      return;
    }
    if (method === "POST" && path === "/user/contact-change/send-otp") {
      if (!authed()) return;
      send(200, { data: { sent: true }, message: "OTP sent" });
      return;
    }
    if (method === "POST" && path === "/user/contact-change/verify-otp") {
      if (!authed()) return;
      const payload = (body ?? {}) as Record<string, unknown>;
      if (payload.code === "123457") {
        send(200, {
          data: {
            verified: true,
            conflictUser: { id: 7, firstname: "Other", email: "other@example.com", token: "must-not-leak", old_token: "old" },
          },
          message: "Verified",
        });
        return;
      }
      if (payload.code !== "123456") {
        send(200, { data: { verified: false }, message: "Invalid code" });
        return;
      }
      send(200, { data: { verified: true, conflictUser: null }, message: "Verified" });
      return;
    }
    if (method === "POST" && path === "/user/contact-change/confirm") {
      if (!authed()) return;
      send(200, { data: { confirmed: true } });
      return;
    }
    if (method === "GET" && path === "/user/transactions") {
      if (!authed()) return;
      send(200, { data: [{ id: 1, amount: 0, type: "bonus" }], total: 1, page: 1, limit: 10, totalPages: 1 });
      return;
    }
    if (method === "GET" && segments[0] === "user" && segments[1] === "transaction") {
      if (!authed()) return;
      send(200, { data: { id: Number(segments[2]), amount: 0 } });
      return;
    }
    if (method === "GET" && path === "/user/zangia-plus/report") {
      if (!authed()) return;
      send(200, { data: { active: false, views: 0 } });
      return;
    }

    // ---- Saved jobs ----
    if (method === "GET" && path === "/user/job/saved") {
      if (!authed()) return;
      send(200, { data: [this.job()], total: 1, page: 1, limit: 10, totalPages: 1 });
      return;
    }
    if (method === "GET" && path === "/user/job/saved-ids") {
      if (!authed()) return;
      send(200, { data: [1254262] });
      return;
    }
    if (method === "POST" && segments[0] === "user" && segments[1] === "job" && segments[2] === "save") {
      if (!authed()) return;
      send(200, { data: { saved: true } });
      return;
    }

    // ---- Search alerts ----
    if (method === "GET" && path === "/search-alerts") {
      if (!authed()) return;
      send(200, { data: [{ id: 7, active: true, search: "developer", locationIds: "25" }] });
      return;
    }
    if (method === "GET" && path === "/search-alerts/check") {
      if (!authed()) return;
      send(200, { data: { eligible: true, status: "inactive", activeCount: 1, limit: 10 } });
      return;
    }
    if (method === "POST" && path === "/search-alerts") {
      if (!authed()) return;
      send(200, { data: { id: 8, active: true, ...(body as Record<string, unknown>) } });
      return;
    }
    if (method === "PATCH" && segments[0] === "search-alerts") {
      if (!authed()) return;
      send(200, { data: { id: Number(segments[1]), active: (body as Record<string, unknown>)?.active } });
      return;
    }
    if (method === "POST" && path === "/search-alerts/unsubscribe") {
      send(200, { data: { unsubscribed: true } });
      return;
    }

    // ---- CV ----
    if (method === "GET" && path === "/user/cv/detail") {
      if (!authed()) return;
      send(200, { data: this.cv });
      return;
    }
    if (method === "POST" && path === "/user/cv/create/cv") {
      if (!authed()) return;
      send(200, { data: this.cv });
      return;
    }
    if (
      method === "POST" &&
      segments[0] === "user" &&
      segments[1] === "cv" &&
      (segments[2] === "create" || segments[2] === "update" || segments[2] === "delete") &&
      !(segments[2] === "update" && segments[3] === "picture")
    ) {
      if (!authed()) return;
      const action = segments[2];
      const section = segments[3] ?? "";
      this.mutateCv(action, section, body);
      send(200, { data: this.cv });
      return;
    }
    if (method === "POST" && path === "/user/cv/update/picture") {
      if (!authed()) return;
      this.cv.picture = (body as Record<string, unknown>)?.stored;
      send(200, { data: this.cv });
      return;
    }
    if (method === "POST" && path === "/user/cv/training-certificate") {
      if (!authed()) return;
      const fields = (body ?? {}) as Record<string, unknown>;
      const training = this.cv.training as Array<Record<string, unknown>>;
      if (fields.id) {
        const item = training.find((entry) => Number(entry.id) === Number(fields.id));
        if (item) {
          item.title = fields.title;
          item.tcenter = fields.tcenter;
          item.descr = fields.descr;
          item.startDate = fields.startDate;
          if (fields.endDate) item.endDate = fields.endDate;
          if (fields.attachFile) item.attachFile = fields.attachFile;
          if (fields.deleteCert === "true") delete item.attachFile;
        }
      } else {
        const id = this.nextId++;
        training.push({
          id,
          langId: Number(fields.langId),
          title: fields.title,
          tcenter: fields.tcenter,
          descr: fields.descr,
          startDate: fields.startDate,
          endDate: fields.endDate ?? null,
          attachFile: fields.attachFile ?? null,
        });
      }
      send(200, { data: this.cv });
      return;
    }
    if (method === "POST" && path === "/upload") {
      if (!authed()) return;
      const fields = (body ?? {}) as Record<string, unknown>;
      send(200, { files: [{ stored: `stored-${String(fields.key)}-${String(fields.id ?? "new")}` }] });
      return;
    }
    if (method === "POST" && path === "/cv/ai/upload") {
      if (!authed()) return;
      send(200, { data: { imported: true, lang_id: Number(((body ?? {}) as Record<string, unknown>).lang_id) } });
      return;
    }
    if (method === "GET" && path === "/cv/ai/usage") {
      if (!authed()) return;
      send(200, { id: 1, userId: 42, aiAbout: { total: 3, avialable: 2 }, aiSuggest: { total: 1, avialable: 0 } });
      return;
    }
    if (method === "GET" && path === "/cv/ai/about") {
      if (!authed()) return;
      send(200, { data: { about_me: "AI generated about me" } });
      return;
    }
    if (method === "GET" && path === "/cv/ai/suggest") {
      if (!authed()) return;
      send(200, { data: { critique: "Add measurable results." } });
      return;
    }
    if (method === "GET" && path === "/cv/ai/career") {
      if (!authed()) return;
      send(200, { data: { plan: ["Learn SQL"] } });
      return;
    }
    if (method === "GET" && (path === "/cv/ai/suggest-history" || path === "/cv/ai/career-history")) {
      if (!authed()) return;
      send(200, { data: [{ id: 1, time: 1 }] });
      return;
    }
    if (method === "GET" && path === "/cv/ai/ai-history") {
      if (!authed()) return;
      send(200, { data: [{ id: 1, type: "about" }], total: 1, page: 1, limit: 10 });
      return;
    }
    if (method === "POST" && (path === "/user/cv/visible-course" || path === "/user/cv/visible-exam" || path === "/user/cv/visible-testly")) {
      if (!authed()) return;
      send(200, { data: { ok: true } });
      return;
    }
    if (method === "GET" && (path === "/user/cv/cv-viewed-companies" || path === "/user/cv/cv-viewed-companies-new")) {
      if (!authed()) return;
      send(200, { data: [{ id: 1, name: "Mock Company" }], total: 1, page: 1, limit: 10, totalPages: 1 });
      return;
    }
    if (method === "GET" && path === "/user/cv/cv-offers-list") {
      if (!authed()) return;
      send(200, { data: [{ id: 5, title: "Mock offer", status: 1 }], total: 1, page: 1, limit: 10, totalPages: 1 });
      return;
    }
    if (method === "POST" && path === "/user/cv/cv-offers-accept") {
      if (!authed()) return;
      send(200, { data: { accepted: true, ...(body as Record<string, unknown>) } });
      return;
    }

    send(404, { message: `Mock route not found: ${method} ${path}`, statusCode: 404 });
  }

  private mutateCv(action: "create" | "update" | "delete", section: string, rawBody: unknown): void {
    const body = (rawBody ?? {}) as Record<string, unknown>;
    const prop =
      section === "skill"
        ? "skills"
        : section === "award"
          ? "awards"
          : section === "attachment"
            ? "attachments"
            : section === "exam"
              ? "exams"
              : section === "internship"
                ? "internships"
                : section;
    const list = (this.cv[prop] as Array<Record<string, unknown>> | undefined) ?? [];

    if (action === "delete") {
      const id = Number(body.id);
      this.cv[prop] = list.filter((item) => Number(item.id) !== id);
      return;
    }

    if (action === "create") {
      const payload = section === "skill" ? body.data : body.data;
      const items = Array.isArray(payload) ? payload : [payload];
      const created = items.map((item) => ({ ...(item as Record<string, unknown>), id: this.nextId++ }));
      this.cv[prop] = [...list, ...created];
      return;
    }

    if (section === "target_position") {
      const items = Array.isArray(body) ? body : [];
      this.cv.targetPositions = items.map((item) => {
        const entry = item as Record<string, unknown>;
        return { branch: { id: entry.branchId }, profession: { id: entry.positionId } };
      });
      return;
    }

    if (["base", "contact"].includes(section)) {
      Object.assign(this.cv, body);
      return;
    }
    if (section === "about") {
      this.cv.about = { mn: body.about, en: body.about };
      return;
    }
    if (section === "leader") {
      this.cv.isLeader = body.isLeader;
      return;
    }
    if (section === "salary") {
      this.cv.salary = { wantedSalary: body.wantedSalary, timeType: body.timeType };
      return;
    }
    if (section === "status") {
      this.cv.status = body.status;
      return;
    }

    const id = Number(body.id);
    this.cv[prop] = list.map((item) => (Number(item.id) === id ? { ...item, ...body } : item));
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

async function parseForm(raw: Buffer, contentType: string): Promise<Record<string, unknown>> {
  const form = await new Response(new Uint8Array(raw), { headers: { "content-type": contentType } }).formData();
  const result: Record<string, unknown> = {};
  for (const [key, value] of form.entries()) {
    result[key] = typeof value === "string" ? value : { filename: value.name, size: value.size, type: value.type };
  }
  return result;
}
