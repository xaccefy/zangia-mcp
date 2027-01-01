import assert from "node:assert/strict";
import { test } from "node:test";
import { ToolInputError, extractToken } from "../src/zangia/client.js";
import {
  buildCvInitRequest,
  buildCvJsonRequest,
  extractTrainingId,
  filterCvByLanguage,
  rateTypeForSkillGroup,
} from "../src/zangia/cv.js";
import { htmlToText, toIsoTime } from "../src/zangia/format.js";

test("buildCvInitRequest posts langId and nested data", () => {
  assert.deepEqual(buildCvInitRequest(1), {
    method: "POST",
    path: "/user/cv/create/cv",
    body: { langId: 1, data: { langId: 1 } },
  });
});

test("singleton update sections post flat payloads", () => {
  const base = buildCvJsonRequest({
    action: "update",
    section: "base",
    langId: 1,
    data: {
      firstname: " Bat ",
      lastname: "Dorj",
      birthdate: "1995-05-05",
      gender: 2,
      dlicenses: "B,C",
      disabilities: "1,2",
      married_status: 1,
    },
  });
  assert.equal(base.path, "/user/cv/update/base");
  assert.deepEqual(base.body, {
    langId: 1,
    firstname: "Bat",
    lastname: "Dorj",
    birthdate: "1995-05-05",
    gender: 2,
    registern: "",
    dlicenses: ["B", "C"],
    marriedStatus: 1,
    disabilities: [1, 2],
    married_status: 1,
  });

  const salary = buildCvJsonRequest({
    action: "update",
    section: "salary",
    langId: 2,
    data: { wantedSalary: 12, timeType: 1 },
  });
  assert.deepEqual(salary.body, { wantedSalary: 12, timeType: 1 });

  const target = buildCvJsonRequest({
    action: "update",
    section: "target_position",
    langId: 1,
    data: [
      { branchId: 20, positionId: 1982 },
      { branchId: 20, positionId: 1980 },
    ],
  });
  assert.equal(target.path, "/user/cv/update/target_position");
  assert.deepEqual(target.body, [
    { branchId: 20, positionId: 1982 },
    { branchId: 20, positionId: 1980 },
  ]);
});

test("education create wraps data, defaults ongoing status, and validates endYear", () => {
  const request = buildCvJsonRequest({
    action: "create",
    section: "education",
    langId: 1,
    data: {
      levelId: 1,
      countryId: 1,
      school: "Монгол Дээд Сургууль",
      startYear: 2014,
      status: 1,
    },
  });
  assert.equal(request.path, "/user/cv/create/education");
  assert.deepEqual(request.body, {
    langId: 1,
    data: {
      langId: 1,
      levelId: 1,
      countryId: 1,
      schoolId: 0,
      school: "Монгол Дээд Сургууль",
      branchId: 0,
      professionId: 0,
      pro: "",
      grade: "",
      startYear: 2014,
      endYear: null,
      status: 1,
    },
  });

  assert.throws(
    () =>
      buildCvJsonRequest({
        action: "create",
        section: "education",
        langId: 1,
        data: { levelId: 1, countryId: 1, school: "X", startYear: 2014 },
      }),
    ToolInputError,
  );
});

test("experience update includes id, langId, and null endOn for current job", () => {
  const request = buildCvJsonRequest({
    action: "update",
    section: "experience",
    langId: 2,
    id: 77,
    data: {
      branchId: 20,
      position: "Backend Developer",
      company: "Mock Company",
      startOn: "2024-01-01",
      status: 1,
    },
  });
  assert.equal(request.path, "/user/cv/update/experience");
  assert.deepEqual(request.body, {
    id: 77,
    langId: 2,
    branchId: 20,
    proId: 0,
    position: "Backend Developer",
    company: "Mock Company",
    companyId: 0,
    companyBranch: 0,
    duties: "",
    startOn: "2024-01-01",
    endOn: null,
    status: 1,
  });
});

test("skill create uses the rate type as the wrapper langId field", () => {
  assert.equal(rateTypeForSkillGroup(3), "percent");
  assert.equal(rateTypeForSkillGroup(2), "options");
  assert.equal(rateTypeForSkillGroup(6), "none");

  const request = buildCvJsonRequest({
    action: "create",
    section: "skill",
    langId: 1,
    data: { skillGroup: 3, skillId: 704, title: "Javascript" },
  });
  assert.equal(request.path, "/user/cv/create/skill");
  assert.deepEqual(request.body, {
    langId: "percent",
    data: [{ skillGroup: 3, skillId: 704, rateId: 0, title: "Javascript" }],
  });

  assert.throws(
    () =>
      buildCvJsonRequest({
        action: "create",
        section: "skill",
        langId: 1,
        data: [
          { skillGroup: 3, skillId: 704 },
          { skillGroup: 2, skillId: 285 },
        ],
      }),
    /one skill group at a time/,
  );

  const update = buildCvJsonRequest({
    action: "update",
    section: "skill",
    langId: 1,
    id: 5,
    data: { skillGroup: 3, skillId: 704, rateId: 8 },
  });
  assert.deepEqual(update.body, { id: 5, skillGroup: 3, skillId: 704, rateId: 8 });
});

test("delete requires id and singleton create is rejected", () => {
  assert.deepEqual(
    buildCvJsonRequest({ action: "delete", section: "award", langId: 1, id: 9, data: {} }),
    { method: "POST", path: "/user/cv/delete/award", body: { id: 9 } },
  );
  assert.throws(() => buildCvJsonRequest({ action: "delete", section: "award", langId: 1, data: {} }), ToolInputError);
  assert.throws(
    () => buildCvJsonRequest({ action: "create", section: "base", langId: 1, data: {} }),
    /use action='update'/,
  );
  assert.throws(
    () => buildCvJsonRequest({ action: "create", section: "training", langId: 1, data: {} }),
    /multipart/,
  );
});

test("extractTrainingId picks the newest matching training without a certificate", () => {
  const cv = {
    training: [
      { id: 10, title: "Node.js", attachFile: null },
      { id: 12, title: "Node.js", attachFile: "already" },
      { id: 14, title: "Node.js", attachFile: null },
      { id: 15, title: "Other", attachFile: null },
    ],
  };
  assert.equal(extractTrainingId(cv, "Node.js"), 14);
  assert.throws(() => extractTrainingId(cv, "Missing"), ToolInputError);
});

test("filterCvByLanguage removes entries for the other language only", () => {
  const filtered = filterCvByLanguage(
    {
      firstname: { mn: "Бат", en: "Bat" },
      education: [
        { id: 1, langId: 1, school: "MN" },
        { id: 2, langId: 2, school: "EN" },
        { id: 3, school: "shared" },
      ],
      skills: [{ id: 4, langId: 2 }],
    },
    1,
  ) as Record<string, unknown>;
  assert.deepEqual(filtered.education, [
    { id: 1, langId: 1, school: "MN" },
    { id: 3, school: "shared" },
  ]);
  assert.deepEqual(filtered.skills, []);
  assert.deepEqual(filtered.firstname, { mn: "Бат", en: "Bat" });
});

test("htmlToText preserves paragraphs and bullets and decodes entities", () => {
  const text = htmlToText("<p>Hello&nbsp;<b>world</b></p><ul><li>One &amp; two</li><li>Three</li></ul><p>&#x4e2d;&#25991;</p>");
  assert.equal(text, "Hello world\n\n- One & two\n- Three\n\n中文");
  assert.equal(htmlToText(undefined), "");
});

test("toIsoTime handles seconds and milliseconds", () => {
  assert.equal(toIsoTime(1797386787), "2026-12-16T02:06:27.000Z");
  assert.equal(toIsoTime(1797386787000), "2026-12-16T02:06:27.000Z");
  assert.equal(toIsoTime("not a date"), null);
});

test("extractToken supports the response shapes used by Zangia and legacy wrappers", () => {
  assert.equal(extractToken({ data: { token: "a" } }), "a");
  assert.equal(extractToken({ token: "b" }), "b");
  assert.equal(extractToken({ data: { data: { accessToken: "c" } } }), "c");
  assert.equal(extractToken({ data: {} }), undefined);
});
