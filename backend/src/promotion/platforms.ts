/**
 * Where a Typefully channel posts: its Typefully social set, the platforms a
 * post on it may go to, and the platforms a new post goes to. One unit is one
 * Typefully draft; `unit.platforms` names the platforms enabled on it.
 */

/** Typefully's platform keys, in the order the desk shows them. LinkedIn first: its text is the shared one. */
export const TYPEFULLY_PLATFORMS = ['linkedin', 'x', 'threads', 'substack', 'bluesky', 'mastodon'] as const;
export type TypefullyPlatform = (typeof TYPEFULLY_PLATFORMS)[number];

/**
 * The platforms a post on Alexey's social set goes to. Alexey, 2026-12-04:
 * "we always need threads and substack", so every new post goes to all four
 * and the desk has no toggle for Threads and Substack Notes (`fixed`).
 */
export const ALEXEY_SOCIAL_DEFAULT_PLATFORMS: TypefullyPlatform[] = ['linkedin', 'x', 'threads', 'substack'];

interface ChannelTarget {
  socialSetId: string;
  /** Platforms the desk offers for a post on this channel. */
  choices: TypefullyPlatform[];
  /** Platforms a new post starts with. */
  defaults: TypefullyPlatform[];
  /** Platforms every post keeps: the desk offers no toggle for them. */
  fixed?: TypefullyPlatform[];
  /** Platforms a unit on this channel must always list: a list without them is refused. */
  required?: TypefullyPlatform[];
  /** Characters per post where the shared text is cut into a thread, beyond THREAD_LIMITS. */
  postLimits?: Partial<Record<TypefullyPlatform, number>>;
}

/** DataTalks.Club's X account posts threads of 280-character posts; Alexey's posts long ones. */
const DTC_LIMITS: Partial<Record<TypefullyPlatform, number>> = { x: 280 };

export const TYPEFULLY_CHANNELS: Record<string, ChannelTarget> = {
  'alexey-social': {
    socialSetId: '188312', choices: ['linkedin', 'x', 'threads', 'substack'], defaults: ALEXEY_SOCIAL_DEFAULT_PLATFORMS, fixed: ['threads', 'substack'], required: ALEXEY_SOCIAL_DEFAULT_PLATFORMS,
  },
  'alexey-x': { socialSetId: '188312', choices: ['x'], defaults: ['x'] },
  'alexey-linkedin': { socialSetId: '188312', choices: ['linkedin'], defaults: ['linkedin'] },
  'dtc-social': { socialSetId: '182343', choices: ['linkedin', 'x'], defaults: ['linkedin', 'x'], postLimits: DTC_LIMITS },
  'dtc-x': { socialSetId: '182343', choices: ['x'], defaults: ['x'], postLimits: DTC_LIMITS },
  'dtc-linkedin': { socialSetId: '182343', choices: ['linkedin'], defaults: ['linkedin'] },
};

export const isTypefullyPlatform = (value: unknown): value is TypefullyPlatform =>
  typeof value === 'string' && (TYPEFULLY_PLATFORMS as readonly string[]).includes(value);

/** Platforms in display order, without repeats. */
export function orderPlatforms(platforms: Iterable<string>): TypefullyPlatform[] {
  const set = new Set(platforms);
  return TYPEFULLY_PLATFORMS.filter((platform) => set.has(platform));
}

/** Platforms that post a thread, and the characters one of their posts holds. */
export const THREAD_LIMITS: Partial<Record<TypefullyPlatform, number>> = { threads: 500, bluesky: 300, mastodon: 500 };
export const THREAD_PLATFORMS = new Set<string>(['x', 'threads', 'bluesky', 'mastodon']);
