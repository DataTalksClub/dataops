import { UsageError } from "../errors.mjs";
import { enc, fields, optionalString, positional, table } from "../format.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Website speaker/author profiles (the _people register)";

export const help = `dataops speakers - the website speaker/author profiles behind _people pages

Usage
  dataops speakers list
  dataops speakers show <person-id>
  dataops speakers create --name NAME --slug SLUG [--bio TEXT] [--bio-short TEXT]
      [--job-title TEXT] [--company TEXT] [--photo-url URL] [--github HANDLE] [--twitter HANDLE]
      [--linkedin HANDLE] [--website URL]
  dataops speakers update <person-id> [same flags as create]
                                  "none" clears the bio, job title, company,
                                  photo or a link
  dataops speakers publish-title <person-id> [--short WEBSITE_SHORT]
                                  set the datatalks.club speaker title to the
                                  stored "<job title> at <company>"

--job-title and --company are plain text, at most 80 characters each, set
only from what the guest or staff stated (never guessed from a bio). The
website speaker headline is "<job title> at <company>".
A guest's submitted form values live on the guest document, not here:
  dataops podcast doc update <doc-id> --field guestRole=TEXT --field guestCompany=TEXT
and are copied to the profile by staff with the flags above.

publish-title writes only the website speaker's title (shown on event and
podcast pages) for the speaker whose short key is the profile slug, or
--short when the website uses another key. It never changes the website
bio, photo, name or event links, nor the profile; repeating it is harmless.
The headline must fit the website's 80 characters.

A profile holds only public facts: name, bio, photo and social links.
Private contact details never live here. The website script resolves
speaker names to profile slugs from this register.

The photo feeds the event picture: at least 800 px on the shorter side,
square-ish, one face, no text or logos, JPG/PNG/WebP. A photo hosted by
DataOps below 800 px is refused; a link elsewhere is not measured.
`;

const LINK_FLAGS = [
  ["github", "github"],
  ["twitter", "twitter"],
  ["linkedin", "linkedin"],
  ["website", "website"],
];

function speakerBody(args, current = {}) {
  const body = {};
  const name = optionalString(args, "name");
  if (name !== undefined) body.name = name;
  const slug = optionalString(args, "slug");
  if (slug !== undefined) body.slug = slug;
  for (const [flag, key] of [["bio", "bio"], ["bioShort", "bioShort"], ["jobTitle", "jobTitle"], ["company", "company"], ["photoUrl", "photoUrl"]]) {
    const value = optionalString(args, flag);
    if (value !== undefined) body[key] = value === "none" ? null : value;
  }
  const links = {};
  for (const [flag, kind] of LINK_FLAGS) {
    const value = optionalString(args, flag);
    if (value !== undefined) links[kind] = value === "none" ? null : value;
  }
  if (Object.keys(links).length) body.links = { ...(current.links || {}), ...links };
  return body;
}

export async function list(args, io) {
  const result = await apiFor(args).get("/api/people");
  if (args.json) return result;
  table(io, result.items || [], [
    ["ID", (person) => person.id],
    ["SLUG", (person) => person.slug],
    ["NAME", (person) => person.name],
  ], "No speaker profiles.");
  return result;
}

export async function show(args, io) {
  const id = positional(args, 0, "dataops speakers show <person-id>");
  const person = await apiFor(args).get(`/api/people/${enc(id)}`);
  if (args.json) return person;
  fields(io, [
    ["id", person.id],
    ["slug", person.slug],
    ["name", person.name],
    ["jobTitle", person.jobTitle],
    ["company", person.company],
    ["headline", [person.jobTitle, person.company].filter(Boolean).join(" at ")],
    ["bioShort", person.bioShort],
    ["bio", person.bio ? `${person.bio.length} chars` : ""],
    ["photo", person.photoUrl],
    ...LINK_FLAGS.map(([, kind]) => [kind, person.links?.[kind]]),
    ["version", person.version],
  ]);
  return person;
}

export async function create(args, io) {
  const body = speakerBody(args);
  if (!body.name) throw new UsageError("--name is required.");
  if (!body.slug) throw new UsageError("--slug is required: the website _people short id.");
  if (body.links) body.links = Object.fromEntries(Object.entries(body.links).filter(([, value]) => value));
  const person = await apiFor(args).post("/api/people", body);
  if (args.json) return person;
  io.print(`Created speaker ${person.id}: ${person.name} (${person.slug}).`);
  return person;
}

export async function update(args, io) {
  const id = positional(args, 0, "dataops speakers update <person-id> ...");
  const api = apiFor(args);
  const current = await api.get(`/api/people/${enc(id)}`);
  const body = speakerBody(args, current);
  if (!Object.keys(body).length) {
    throw new UsageError("Nothing to change. See `dataops speakers --help`.");
  }
  if (body.links) body.links = Object.fromEntries(Object.entries(body.links).filter(([, value]) => value));
  const person = await api.put(`/api/people/${enc(id)}`, { ...body, version: current.version });
  if (args.json) return person;
  io.print(`Updated speaker ${person.id}: ${person.name} (${person.slug}).`);
  return person;
}

export async function publishTitle(args, io) {
  const id = positional(args, 0, "dataops speakers publish-title <person-id> [--short WEBSITE_SHORT]");
  const short = optionalString(args, "short");
  const result = await apiFor(args).post(`/api/people/${enc(id)}/site-title`, short === undefined ? {} : { short });
  if (args.json) return result;
  io.print(`Website speaker ${result.short} (${result.name}) title: ${result.title}`);
  return result;
}

export const commands = {
  list,
  show,
  create,
  update,
  "publish-title": publishTitle,
};
