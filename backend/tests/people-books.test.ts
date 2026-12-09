import { before, after, describe, it } from "node:test";
import assert from "node:assert";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handler } from "../src/handler";
import { createTables, startLocal, stopLocal } from "../scripts/local-dynamodb";
import { personHeadline } from "../src/db/people";
import { getClient } from "../src/db/client";
import { setSiteTransportForTests } from "../src/sitePublish/siteClient";

const invoke = (method: string, path: string, body?: unknown) =>
  handler(
    { httpMethod: method, path, headers: {}, queryStringParameters: {}, body: body === undefined ? null : JSON.stringify(body) },
    {},
  );
const data = (response: any) => JSON.parse(response.body);

describe("people and books registers", () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    client = await getClient(await startLocal());
    await createTables(client);
  });
  after(stopLocal);

  it("stores a plain-text job title and company, up to 80 characters, and clears them with null", async () => {
    const created = data(await invoke("POST", "/api/people", { name: "Job Example", slug: "jobexample", jobTitle: "Founder and CEO", company: "Example Co" }));
    assert.equal(created.jobTitle, "Founder and CEO");
    assert.equal(created.company, "Example Co");
    assert.equal(personHeadline(created), "Founder and CEO at Example Co");
    assert.equal(personHeadline({ company: "Example Co" }), "Example Co");
    assert.equal(personHeadline({}), "");
    for (const jobTitle of ["x".repeat(81), "  ", " padded", "<b>CEO</b>", 5]) {
      const bad = await invoke("POST", "/api/people", { name: "Bad", slug: "badjob", jobTitle });
      assert.equal(bad.statusCode, 400, String(jobTitle));
    }
    const ok = await invoke("POST", "/api/people", { name: "Max", slug: "maxjob", company: "x".repeat(80) });
    assert.equal(ok.statusCode, 201, ok.body);
    const cleared = data(await invoke("PUT", `/api/people/${created.id}`, { version: 1, jobTitle: null }));
    assert.equal(cleared.jobTitle, undefined);
    assert.equal(cleared.company, "Example Co");
    for (const person of data(await invoke("GET", "/api/people")).items) {
      assert.equal((await invoke("DELETE", `/api/people/${person.id}`, { version: person.version })).statusCode, 204);
    }
  });

  it("publishes only the stored headline as the website speaker title", async () => {
    const requests: Array<{ method: string; url: string; auth: string; body: any }> = [];
    const speakers = new Map([["titleexample", { short: "titleexample", name: "Title Example", title: "Old headline", bio: "Kept bio" }]]);
    setSiteTransportForTests({
      credential: async () => "synthetic-token",
      fetch: (async (url: string, init: any) => {
        const body = init.body ? JSON.parse(init.body) : undefined;
        requests.push({ method: init.method, url, auth: init.headers.Authorization, body });
        const short = decodeURIComponent(new URL(url).pathname.split("/").pop()!);
        const speaker = speakers.get(short);
        if (!speaker) return new Response(JSON.stringify({ error: { code: "speaker_not_found" } }), { status: 404 });
        speaker.title = body.title;
        return new Response(JSON.stringify({ speaker: { id: 7, short, name: speaker.name, kind: "person", title: speaker.title, public_path: `/people/${short}` } }), { status: 200 });
      }) as typeof fetch,
    });
    try {
      const person = data(await invoke("POST", "/api/people", { name: "Title Example", slug: "titleexample", bio: "Profile bio", photoUrl: "https://example.com/t.jpg", jobTitle: "CEO & Founder", company: "Example Co" }));
      const published = await invoke("POST", `/api/people/${person.id}/site-title`, {});
      assert.equal(published.statusCode, 200, published.body);
      assert.deepEqual(data(published), { personId: person.id, short: "titleexample", name: "Title Example", title: "CEO & Founder at Example Co" });
      assert.deepEqual(requests, [{
        method: "PATCH",
        url: "https://datatalks.club/api/v1/admin/events/speakers/titleexample",
        auth: "Bearer synthetic-token",
        body: { title: "CEO & Founder at Example Co" },
      }]);
      assert.equal(speakers.get("titleexample")!.bio, "Kept bio");
      // The profile itself is not written.
      const after = data(await invoke("GET", `/api/people/${person.id}`));
      assert.equal(after.version, person.version);
      assert.equal(after.bio, "Profile bio");

      // Repeating is harmless; an explicit short targets another website key.
      speakers.set("other-key", { short: "other-key", name: "Other", title: "", bio: "" });
      assert.equal((await invoke("POST", `/api/people/${person.id}/site-title`, { short: "other-key" })).statusCode, 200);
      assert.equal(requests.at(-1)!.url, "https://datatalks.club/api/v1/admin/events/speakers/other-key");

      const missing = await invoke("POST", `/api/people/${person.id}/site-title`, { short: "nobody" });
      assert.equal(missing.statusCode, 404);
      assert.equal(data(missing).code, "speaker-not-found");
      assert.equal((await invoke("POST", `/api/people/${person.id}/site-title`, { short: "../x" })).statusCode, 400);
      assert.equal((await invoke("POST", `/api/people/${person.id}/site-title`, { title: "Spoofed" })).statusCode, 400);
      assert.equal((await invoke("GET", `/api/people/${person.id}/site-title`)).statusCode, 405);
      assert.equal((await invoke("POST", "/api/people/nope/site-title", {})).statusCode, 404);

      const count = requests.length;
      const bare = data(await invoke("POST", "/api/people", { name: "Bare", slug: "bareexample" }));
      const none = await invoke("POST", `/api/people/${bare.id}/site-title`, {});
      assert.equal(none.statusCode, 400);
      assert.match(data(none).error, /no job title or company/);
      const long = data(await invoke("POST", "/api/people", { name: "Long", slug: "longexample", jobTitle: "x".repeat(60), company: "y".repeat(30) }));
      const tooLong = await invoke("POST", `/api/people/${long.id}/site-title`, {});
      assert.equal(tooLong.statusCode, 400);
      assert.match(data(tooLong).error, /94 characters/);
      assert.equal(requests.length, count, "refused headlines never reach the website");
    } finally {
      setSiteTransportForTests();
      for (const person of data(await invoke("GET", "/api/people")).items) {
        await invoke("DELETE", `/api/people/${person.id}`, { version: person.version });
      }
    }
  });

  it("creates, reads, updates with versions, and deletes speaker profiles", async () => {
    const created = await invoke("POST", "/api/people", {
      name: "Ada Example",
      slug: "adaexample",
      bioShort: "A synthetic speaker.",
      bio: "A synthetic speaker bio.",
      photoUrl: "https://example.com/ada.jpg",
      links: { github: "adaexample", website: "https://example.com" },
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(data(created).version, 1);

    const read = data(await invoke("GET", `/api/people/${data(created).id}`));
    assert.equal(read.name, "Ada Example");
    assert.equal((await invoke("GET", "/api/people/nope")).statusCode, 404);

    const listed = data(await invoke("GET", "/api/people"));
    assert.equal(listed.items.length, 1);

    const clash = await invoke("POST", "/api/people", { name: "Ada Clone", slug: "adaexample" });
    assert.equal(clash.statusCode, 409);

    const bad = await invoke("POST", "/api/people", { name: "No Slug" });
    assert.equal(bad.statusCode, 400);
    const badLink = await invoke("POST", "/api/people", {
      name: "Bad Link",
      slug: "badlink",
      links: { myspace: "https://example.com" },
    });
    assert.equal(badLink.statusCode, 400);

    const updated = data(
      await invoke("PUT", `/api/people/${read.id}`, {
        version: 1,
        links: { github: "ada-example", website: "https://example.com" },
      }),
    );
    assert.equal(updated.version, 2, JSON.stringify(updated));
    assert.equal(updated.links.github, "ada-example", "PUT replaces links wholesale; the CLI merges");
    const stale = await invoke("PUT", `/api/people/${read.id}`, { version: 1, bio: "stale" });
    assert.equal(stale.statusCode, 409);

    const cleared = data(
      await invoke("PUT", `/api/people/${read.id}`, { version: 2, photoUrl: null, bio: null }),
    );
    assert.equal(cleared.photoUrl, undefined);
    assert.equal(
      (await invoke("DELETE", `/api/people/${read.id}`, { version: 1 })).statusCode,
      409,
    );
    assert.equal((await invoke("DELETE", `/api/people/${read.id}`, { version: 3 })).statusCode, 204);
    assert.equal((await invoke("GET", `/api/people/${read.id}`)).statusCode, 404);
  });

  it("creates, reads, updates with versions, and deletes books", async () => {
    const created = await invoke("POST", "/api/books", {
      title: "Synthetic Book",
      slug: "synthetic-book",
      authors: [{ name: "Ada Example", slug: "adaexample" }],
      description: "A synthetic book description.",
      startDate: "2027-01-18",
      endDate: "2027-01-22",
      links: [{ text: "Publisher", url: "https://example.com/book" }],
      coverUrl: "https://example.com/cover.jpg",
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(data(created).version, 1);

    const read = data(await invoke("GET", `/api/books/${data(created).id}`));
    assert.equal(read.title, "Synthetic Book");
    assert.equal((await invoke("GET", "/api/books/nope")).statusCode, 404);
    assert.equal(data(await invoke("GET", "/api/books")).items.length, 1);

    const clash = await invoke("POST", "/api/books", { title: "Clone", authors: [{ name: "Clone" }], slug: "synthetic-book" });
    assert.equal(clash.statusCode, 409);

    for (const [body, message] of [
      [{ title: "No Authors" }, /authors/],
      [{ title: "Bad Date", authors: [{ name: "A" }], startDate: "2027-13-01" }, /startDate/],
      [{ title: "Bad Range", authors: [{ name: "A" }], startDate: "2027-02-01", endDate: "2027-01-01" }, /range/],
      [{ title: "Bad Link", authors: [{ name: "A" }], links: [{ text: "X", url: "http://insecure.example" }] }, /links/],
      [{ title: "Bad Cover", authors: [{ name: "A" }], coverUrl: "notaurl" }, /coverUrl/],
    ] as Array<[Record<string, unknown>, RegExp]>) {
      const response = await invoke("POST", "/api/books", body);
      assert.equal(response.statusCode, 400, JSON.stringify(body));
      assert.match(data(response).error, message);
    }

    const updated = data(
      await invoke("PUT", `/api/books/${read.id}`, { version: 1, endDate: "2027-01-23" }),
    );
    assert.equal(updated.endDate, "2027-01-23");
    assert.equal((await invoke("PUT", `/api/books/${read.id}`, { version: 1, title: "stale" })).statusCode, 409);
    assert.equal((await invoke("DELETE", `/api/books/${read.id}`, { version: 2 })).statusCode, 204);
    assert.equal(data(await invoke("GET", "/api/books")).items.length, 0);
  });
});
