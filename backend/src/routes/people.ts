/**
 * /api/people: the speaker/author profile register.
 *
 * One record holds the public facts a website `_people/<slug>.md` profile
 * renders (name, bio, photo, social links). Private contact details never
 * live here; the website script resolves names to slugs from this register.
 */
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { LambdaEvent, LambdaResponse } from "../types";
import {
  createPerson,
  deletePerson,
  getPerson,
  listPeople,
  personHeadline,
  updatePerson,
  type Person,
} from "../db/people";
import { json, parseJsonObjectEventOrEmpty as parse } from "../http";
import { resolveInteractiveActor } from "../identity/actor";
import { assertHostedGuestPhoto, GuestPhotoError } from "../guestPhoto";
import { SiteError, SPEAKER_SHORT, SPEAKER_TITLE_MAX, updateSpeakerTitle } from "../sitePublish/siteClient";

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,199}$/;
const WRITABLE = new Set(["name", "slug", "bio", "bioShort", "jobTitle", "company", "photoUrl", "links", "version"]);

const httpsUrl = (value: unknown) => {
  try {
    return typeof value === "string" && new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

/** Validate a full person shape (after merging a PUT onto the current one). */
function validate(body: Record<string, any>): string {
  const unknown = Object.keys(body).find((name) => !WRITABLE.has(name));
  if (unknown) return `Unknown field: ${unknown}`;
  if (
    typeof body.name !== "string" ||
    !body.name.trim() ||
    body.name.length > 200
  )
    return "Invalid name";
  if (typeof body.slug !== "string" || !SLUG.test(body.slug)) return "Invalid slug";
  for (const name of ["bio", "bioShort", "photoUrl"] as const) {
    if (body[name] === null || body[name] === undefined) continue;
    if (typeof body[name] !== "string") return `Invalid ${name}`;
  }
  for (const name of ["jobTitle", "company"] as const) {
    const value = body[name];
    if (value === null || value === undefined) continue;
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.length > 80 ||
      value !== value.trim() ||
      /[\u0000-\u001f\u007f<>]/.test(value)
    )
      return `Invalid ${name}`;
  }
  if (typeof body.bio === "string" && (body.bio.length > 20000)) return "Invalid bio";
  if (typeof body.bioShort === "string" && (!body.bioShort.trim() || body.bioShort.length > 500))
    return "Invalid bioShort";
  if (typeof body.photoUrl === "string" && !httpsUrl(body.photoUrl)) return "Invalid photoUrl";
  if (body.links !== undefined && body.links !== null) {
    if (typeof body.links !== "object" || Array.isArray(body.links)) return "Invalid links";
    for (const [kind, url] of Object.entries(body.links)) {
      if (!["github", "twitter", "linkedin", "website"].includes(kind)) return `Invalid link: ${kind}`;
      if (typeof url !== "string" || !url.trim() || url.length > 300) return `Invalid link: ${kind}`;
    }
  }
  return "";
}

/** A photo hosted by DataOps must be large enough for the event picture; returns the reason when not. */
async function photoProblem(photoUrl: unknown, previous: unknown): Promise<string> {
  if (typeof photoUrl !== "string" || photoUrl === previous) return "";
  try {
    await assertHostedGuestPhoto(photoUrl);
    return "";
  } catch (error) {
    if (error instanceof GuestPhotoError) return error.message;
    throw error;
  }
}

/** Another person already holds this website slug. Duplicates are refused, never merged. */
function duplicateOf(candidate: Partial<Person>, people: Person[], selfId: string | null) {
  for (const other of people) {
    if (other.id === selfId) continue;
    if (candidate.slug && other.slug === candidate.slug)
      return `slug already used by person ${other.id}`;
  }
  return "";
}

export async function handlePeopleRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse> {
  const match = path.match(/^\/api\/people(?:\/([^/]+)(\/site-title)?)?\/?$/);
  if (!match) return json(404, { error: "Not found" });
  const [, id, siteTitle] = match;
  if (id && !ID.test(id)) return json(404, { error: "Not found" });
  const resolved = await resolveInteractiveActor(
    client,
    event,
    method === "GET" ? "work-read" : "work-write",
  );
  if (!resolved.ok) return resolved.response;

  if (siteTitle) {
    if (method !== "POST") return json(405, { error: "Method not allowed" });
    return publishSiteTitle(client, id, parse(event));
  }

  if (method === "GET" && !id) {
    return json(200, { items: await listPeople(client) });
  }

  if (method === "GET" && id) {
    const person = await getPerson(client, id);
    return person ? json(200, person) : json(404, { error: "Not found" });
  }

  const body = parse(event);
  if (!body) return json(400, { error: "Invalid JSON" });

  if (method === "POST" && !id) {
    if (Object.hasOwn(body, "version")) return json(400, { error: "version is system-owned" });
    const candidate = { ...body } as Record<string, any>;
    const error = validate(candidate);
    if (error) return json(400, { error });
    const photoError = await photoProblem(candidate.photoUrl, undefined);
    if (photoError) return json(400, { error: photoError });
    const duplicate = duplicateOf(candidate, await listPeople(client), null);
    if (duplicate) return json(409, { error: duplicate });
    const created = await createPerson(client, candidate as Parameters<typeof createPerson>[1]);
    return json(201, created);
  }

  if (!id) return json(405, { error: "Method not allowed" });
  const existing = await getPerson(client, id);
  if (!existing) return json(404, { error: "Not found" });
  if (body.version !== existing.version)
    return json(409, { error: "Person changed; reload and retry" });

  if (method === "PUT") {
    const unknown = Object.keys(body).find((name) => !WRITABLE.has(name));
    if (unknown) return json(400, { error: `Unknown field: ${unknown}` });
    const { version: _version, ...changes } = body;
    const merged = Object.fromEntries(
      [...WRITABLE]
        .filter((name) => name !== "version")
        .map((name) => [name, Object.hasOwn(changes, name) ? changes[name] : (existing as any)[name]]),
    );
    const error = validate(merged);
    if (error) return json(400, { error });
    const photoError = await photoProblem(merged.photoUrl, existing.photoUrl);
    if (photoError) return json(400, { error: photoError });
    const duplicate = duplicateOf(merged, await listPeople(client), id);
    if (duplicate) return json(409, { error: duplicate });
    let next: Person;
    try {
      next = await updatePerson(client, existing, changes);
    } catch {
      return json(409, { error: "Conflicting update" });
    }
    return json(200, next);
  }

  if (method === "DELETE") {
    try {
      await deletePerson(client, existing);
      return { statusCode: 204, headers: {}, body: "" };
    } catch {
      return json(409, { error: "Conflicting delete" });
    }
  }
  return json(405, { error: "Method not allowed" });
}

/**
 * Push the stored "<job title> at <company>" headline to the website speaker
 * with this profile's slug (or an explicit `short`). Only the website title is
 * written; the profile, and the speaker's bio, photo, name and event links on
 * the website, are left untouched. Repeating it is harmless.
 */
async function publishSiteTitle(
  client: DynamoDBDocumentClient,
  id: string,
  body: Record<string, any> | null,
): Promise<LambdaResponse> {
  if (!body) return json(400, { error: "Invalid JSON" });
  const unknown = Object.keys(body).find((name) => name !== "short");
  if (unknown) return json(400, { error: `Unknown field: ${unknown}` });
  if (body.short !== undefined && (typeof body.short !== "string" || !SPEAKER_SHORT.test(body.short)))
    return json(400, { error: "Invalid short" });
  const person = await getPerson(client, id);
  if (!person) return json(404, { error: "Not found" });
  const title = personHeadline(person);
  if (!title)
    return json(400, { error: "The profile has no job title or company; set them with speakers update first" });
  if (title.length > SPEAKER_TITLE_MAX)
    return json(400, {
      error: `The headline "${title}" is ${title.length} characters; the website allows ${SPEAKER_TITLE_MAX}. Shorten the job title or company`,
    });
  const short = (body.short as string | undefined) ?? person.slug;
  if (!SPEAKER_SHORT.test(short)) return json(400, { error: "The profile slug is not a website speaker short key; pass short" });
  try {
    const speaker = await updateSpeakerTitle(short, title);
    return json(200, { personId: person.id, short: speaker.short, name: speaker.name, title: speaker.title });
  } catch (error) {
    if (!(error instanceof SiteError)) throw error;
    const status = error.status === 404 ? 404 : error.code === "site-rejected" ? 422 : error.retryable ? 503 : 502;
    return json(status, { error: error.message, code: error.code, retryable: error.retryable });
  }
}
