/**
 * Keeping a unit and its Typefully draft in step without losing either side's
 * changes (pure). `typefully.copyHashes` records what each platform of the
 * draft said when DataOps last wrote or read it. Against that baseline, per
 * platform:
 *
 *   Typefully unchanged             DataOps' version wins (an edit, a platform
 *                                   added or one an owner took off the post)
 *   DataOps unchanged               Typefully's version wins (edited, switched
 *                                   on or off in Typefully): it comes into the unit
 *   both changed to the same text   nothing to do
 *   both changed differently        a conflict: nothing is sent, the person decides
 *
 * So a platform someone switched on in Typefully is never switched off, and
 * a per-platform text written in Typefully is never overwritten by the
 * shared text.
 */
import { dtcMentionCount } from './brandMention';
import { PromotionError, type PromoUnit } from './model';
import { PLATFORM_LABELS, adaptShared, composeCopy, parseCopy, platformHashes, platformPosts, postsHash, samePosts } from './platformCopy';
import { orderPlatforms, type TypefullyPlatform } from './platforms';
import { draftPosts, unitPosts, type TypefullyDraftRecord } from './typefully';

export interface DraftMerge {
  platforms: TypefullyPlatform[];
  body: string | undefined;
  /** Every platform's posts after the merge: what the draft holds once DataOps sends them. */
  posts: Record<string, string[]>;
  /** Platforms whose Typefully version came into the unit. */
  fromTypefully: TypefullyPlatform[];
  /** Platforms enabled in Typefully that the merged unit no longer posts to (an owner took them off). */
  removed: TypefullyPlatform[];
  /** Platforms changed on both sides; nothing may be sent while there are any. */
  conflicts: TypefullyPlatform[];
  /**
   * Platforms whose words already match Typefully. X thread boundaries must
   * also match so a split of an existing post is sent to Typefully.
   */
  unchanged: TypefullyPlatform[];
  /** The baseline once the draft holds `posts` (sent) or stays as Typefully has it (not sent). */
  copyHashes: Record<string, string>;
}

/**
 * Merge `next` (the unit as DataOps wants it; `current` is the unit as last
 * saved) with the draft as Typefully has it now. Throws when the unit has no
 * baseline: a draft linked before baselines existed needs a sync first.
 */
export function mergeDraft(current: PromoUnit, next: PromoUnit, record: TypefullyDraftRecord, send = true): DraftMerge {
  const base = current.typefully?.copyHashes;
  if (!base) {
    throw new PromotionError(409, 'typefully_baseline_missing', `Typefully draft ${record.id} has not been read into DataOps yet; run the Typefully sync`);
  }
  const ours = unitPosts(next);
  const theirs = draftPosts(record);
  const before = readable(current.body);
  const after = parseCopy(next.body || '');
  // A platform DataOps never gave its own text follows the shared one: a change there is only the shared text moving.
  // The first platform (LinkedIn when the post goes there) is where the shared text is written: it never just follows.
  const owner = orderPlatforms(next.platforms || [])[0];
  const followsShared = (platform: TypefullyPlatform) => platform !== owner && !after.own[platform] && !before?.own[platform];
  const shared = (platform: TypefullyPlatform) => platformPosts(next.body || '', [platform])[platform];
  const all = orderPlatforms([...Object.keys(base), ...Object.keys(theirs), ...Object.keys(ours)]);
  const posts: Record<string, string[]> = {};
  const fromTypefully: TypefullyPlatform[] = [];
  const conflicts: TypefullyPlatform[] = [];
  for (const platform of all) {
    const was = base[platform];
    const them = theirs[platform] ? postsHash(theirs[platform]) : undefined;
    const us = ours[platform] ? postsHash(ours[platform]) : undefined;
    if (them === was || them === us) {
      if (ours[platform]) posts[platform] = ours[platform];
      continue;
    }
    // Typefully changed it. DataOps did not, or only by moving the shared text: Typefully's version comes in.
    if (us !== was && !(followsShared(platform) && them && us)) {
      conflicts.push(platform);
      continue;
    }
    fromTypefully.push(platform);
    if (!theirs[platform]) continue;
    // Switched on in Typefully with the shared text as it was: it follows the shared text from now on.
    const following = followsShared(platform) && before && samePosts(theirs[platform], [adaptShared(before.shared, platform)]);
    posts[platform] = following ? shared(platform) : theirs[platform];
  }
  const platforms = orderPlatforms(Object.keys(posts));
  const unchanged = platforms.filter((platform) => theirs[platform]
    && (platform === 'x'
      ? theirs.x.length === posts.x.length && theirs.x.every((post, index) => samePosts([post], [posts.x[index]]))
      : samePosts(theirs[platform], posts[platform]))
    && dtcMentionCount(theirs[platform], platform) === dtcMentionCount(posts[platform], platform));
  const held = Object.fromEntries(platforms.map((platform) => [platform, unchanged.includes(platform) ? theirs[platform] : posts[platform]]));
  return {
    platforms,
    body: fromTypefully.length ? composeCopy(posts) : next.body,
    posts,
    fromTypefully,
    removed: orderPlatforms(Object.keys(theirs).filter((platform) => !posts[platform])),
    conflicts,
    unchanged,
    copyHashes: platformHashes(send ? held : theirs),
  };
}

/** The body as parseCopy reads it, or null when it cannot be read one way only. */
function readable(body: string | undefined): ReturnType<typeof parseCopy> | null {
  try {
    return parseCopy(body || '');
  } catch {
    return null;
  }
}

export function conflictError(merge: DraftMerge, draftId: string): PromotionError {
  const names = merge.conflicts.map((platform) => PLATFORM_LABELS[platform]).join(', ');
  return new PromotionError(409, 'typefully_conflict',
    `${names} changed in Typefully (draft ${draftId}) and here since the last sync. Copy one version over the other, then save again`);
}
