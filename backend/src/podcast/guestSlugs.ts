import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { listPeople } from "../db/people";
import type { PodcastGuest } from "../db/podcastEpisodes";
import { SITE_ORIGIN } from "../sitePublish/siteClient";

type Profile = { name: string; slug: string };
type PublicProfiles = { byName: Profile[]; publishedSlugs: Set<string> };

const nameKey = (name: string) => name.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
const websiteSlug = /^[a-z0-9][a-z0-9-]{0,199}$/;
const publicPath = /^\/people\/([a-z0-9][a-z0-9-]{0,199})\.html$/;

let publicFetch: typeof fetch | undefined;
let catalogue: { expiresAt: number; profiles: Promise<PublicProfiles> } | undefined;

export function setPublicGuestProfileFetchForTests(fetcher?: typeof fetch) {
  publicFetch = fetcher;
  catalogue = undefined;
}

async function fetchPublicFile(path: string, fetcher: typeof fetch): Promise<Response> {
  const response = await fetcher(`${SITE_ORIGIN}${path}`, {
    redirect: "error",
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error(`Public people file ${path} returned HTTP ${response.status}`);
  return response;
}

async function loadNamedProfiles(fetcher: typeof fetch): Promise<Profile[]> {
  const response = await fetchPublicFile("/wiki/graph/graph.json", fetcher);
  const body = await response.json() as { nodes?: Array<{ type?: string; title?: string; url?: string }> };
  if (!Array.isArray(body.nodes)) throw new Error("Public people catalogue has no nodes");
  return body.nodes.flatMap((node) => {
    if (node?.type !== "person" || typeof node.title !== "string" || typeof node.url !== "string") return [];
    const match = publicPath.exec(node.url);
    return match ? [{ name: node.title, slug: match[1] }] : [];
  });
}

/** The sitemap includes newly published profiles before the named wiki catalogue is refreshed. */
async function loadPublishedSlugs(fetcher: typeof fetch): Promise<Set<string>> {
  const response = await fetchPublicFile("/sitemaps/people.xml", fetcher);
  const xml = await response.text();
  const entries = xml.matchAll(/<loc>https:\/\/datatalks\.club(\/people\/[a-z0-9-]+\.html)<\/loc>/g);
  return new Set(Array.from(entries, ([, path]) => publicPath.exec(path)?.[1] ?? "").filter(Boolean));
}

function lookupUnavailable(error: unknown) {
  console.warn("Could not load podcast guest profiles from the public website:", error);
}

function publicProfiles(): Promise<PublicProfiles> {
  if (!publicFetch && process.env.NODE_ENV === "test") {
    return Promise.resolve({ byName: [], publishedSlugs: new Set() });
  }
  if (catalogue && catalogue.expiresAt > Date.now()) return catalogue.profiles;

  const fetcher = publicFetch ?? fetch;
  const profiles = Promise.all([
    loadNamedProfiles(fetcher).catch((error: unknown) => { lookupUnavailable(error); return []; }),
    loadPublishedSlugs(fetcher).catch((error: unknown) => { lookupUnavailable(error); return new Set<string>(); }),
  ]).then(([byName, publishedSlugs]) => ({ byName, publishedSlugs }));
  catalogue = { expiresAt: Date.now() + 5 * 60_000, profiles };
  return profiles;
}

function profileSlug(profiles: Profile[], guest: PodcastGuest, generated: string): string | undefined {
  const matches = profiles.filter((profile) => nameKey(profile.name) === nameKey(guest.name));
  if (matches.length === 1) return matches[0].slug;
  return matches.find((profile) => profile.slug === guest.slug)?.slug
    ?? matches.find((profile) => profile.slug === generated)?.slug;
}

/** Resolve guest IDs from the speaker register and public site before using the name convention. */
export async function resolveGuestSlugs(client: DynamoDBDocumentClient, guests: PodcastGuest[]): Promise<PodcastGuest[]> {
  if (!guests.length) return guests;
  const people = await listPeople(client);
  return Promise.all(guests.map(async (guest) => {
    const name = nameKey(guest.name).normalize("NFKD").replace(/[^a-z0-9 -]/g, "");
    const generated = name.replaceAll(" ", "").replace(/^-+|-+$/g, "");
    const kebab = name.replace(/\s+/g, "-");
    const registered = profileSlug(people, guest, generated);
    if (registered) return { ...guest, slug: registered };

    const { byName, publishedSlugs } = await publicProfiles();
    const published = profileSlug(byName, guest, generated)
      ?? [generated, generated.replaceAll("-", ""), kebab].find((candidate) => publishedSlugs.has(candidate));
    const fallback = guest.slug && guest.slug !== kebab ? guest.slug : generated;
    const slug = published ?? fallback;
    return websiteSlug.test(slug) ? { ...guest, slug } : guest;
  }));
}
