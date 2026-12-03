import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getClient } from '../src/db/client';
import { TABLE_CARDS, TABLE_TEMPLATES } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handlePromotionRoutes } from '../src/routes/promotion';
import { addDays, berlinToday, channelFamily, MAX_VIDEO_BYTES, type PromoUnit } from '../src/promotion/model';
import { setFileStorageClientForTests, setMediaSignerForTests } from '../src/storage';

const today = berlinToday();

/** A fake bucket: HeadObject answers for the objects a test "uploaded". */
const objects = new Map<string, { size: number; contentType: string }>();
const signed: Array<{ kind: string; input: Record<string, unknown>; expiresIn: number }> = [];

describe('Short videos (alexey-shorts)', () => {
  let client: DynamoDBDocumentClient;

  before(async () => {
    process.env.SKIP_AUTH = 'true';
    process.env.TASK_FILES_BUCKET = 'task-files-test';
    setFileStorageClientForTests({
      send: (async (command: unknown) => {
        if (command instanceof HeadObjectCommand) {
          const object = objects.get(String(command.input.Key));
          if (!object) throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
          return { ContentLength: object.size, ContentType: object.contentType };
        }
        throw new Error(`unexpected S3 command ${(command as object).constructor.name}`);
      }) as never,
    });
    setMediaSignerForTests(async (_client, command, options) => {
      const kind = command instanceof PutObjectCommand ? 'put' : command instanceof GetObjectCommand ? 'get' : 'other';
      signed.push({ kind, input: command.input as Record<string, unknown>, expiresIn: options.expiresIn });
      return `https://s3.test/${kind}/${String(command.input.Key)}`;
    });
    client = await getClient(await startLocal());
    await createTables(client);
    await client.send(new PutCommand({
      TableName: TABLE_TEMPLATES,
      Item: { PK: 'TEMPLATE#tpl-webinar', SK: 'TEMPLATE#tpl-webinar', id: 'tpl-webinar', type: 'webinar', name: 'Webinar', version: 1, taskDefinitions: [] },
    }));
    await client.send(new PutCommand({
      TableName: TABLE_CARDS,
      Item: {
        PK: 'CARD#s1', SK: 'CARD#s1', id: 's1', version: 1, title: 'Card s1', status: 'active', stage: 'preparation',
        anchorDate: addDays(today, 20), taskCount: 0, openTaskCount: 0, templateId: 'tpl-webinar', templateVersion: 1,
        templateDefinitionSnapshot: { taskRefs: [] }, selectedOptionalGroups: [],
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      },
    }));
  });

  after(async () => {
    setFileStorageClientForTests();
    setMediaSignerForTests();
    delete process.env.TASK_FILES_BUCKET;
    await stopLocal();
  });

  async function call(method: string, suffix: string, body?: unknown) {
    const res = await handlePromotionRoutes(`/api/promotion${suffix}`, method, {
      httpMethod: method,
      path: `/api/promotion${suffix}`,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {},
    }, client, null);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  const CAPTIONS = 'TikTok\nHow I review posts in 30 seconds #dataengineering\n\nInstagram\nReviewing posts fast.\n\nYouTube\nTitle: Reviewing posts in 30 seconds\nThe whole flow.';

  async function short(title = 'Short'): Promise<PromoUnit> {
    const created = await call('POST', '/units', {
      occasionKey: 'card:s1', channel: 'alexey-shorts', title, body: CAPTIONS, plannedDate: addDays(today, 5),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.unit;
  }

  it('lists the channel and keeps it its own coverage family', async () => {
    const channels = (await call('GET', '/channels')).body.channels;
    assert.ok(channels.some((channel: { id: string }) => channel.id === 'alexey-shorts'));
    assert.equal(channelFamily('alexey-shorts'), 'alexey-shorts');
  });

  it('signs a PUT for the video with its type and size, under the unit prefix', async () => {
    const unit = await short();
    signed.length = 0;
    const res = await call('POST', `/units/${unit.id}/media/upload-url`, { name: 'clip.mp4', contentType: 'video/mp4', size: 12345 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.key, new RegExp(`^promotion-media/${unit.id}/[0-9a-f-]{36}/clip\\.mp4$`));
    assert.equal(res.body.url, `https://s3.test/put/${res.body.key}`);
    assert.deepEqual(res.body.headers, { 'content-type': 'video/mp4' });
    assert.equal(signed[0].kind, 'put');
    assert.equal(signed[0].input.Bucket, 'task-files-test');
    assert.equal(signed[0].input.ContentType, 'video/mp4');
    assert.equal(signed[0].input.ContentLength, 12345);

    const poster = await call('POST', `/units/${unit.id}/media/upload-url`, { kind: 'poster', name: 'poster.jpg', contentType: 'image/jpeg', size: 2000 });
    assert.equal(poster.status, 200);
  });

  it('refuses other file types, oversize files and non-video channels', async () => {
    const unit = await short();
    const gif = await call('POST', `/units/${unit.id}/media/upload-url`, { name: 'a.gif', contentType: 'image/gif', size: 10 });
    assert.equal(gif.body.code, 'unsupported_video');
    const big = await call('POST', `/units/${unit.id}/media/upload-url`, { name: 'a.mp4', contentType: 'video/mp4', size: MAX_VIDEO_BYTES + 1 });
    assert.equal(big.status, 413);
    assert.equal(big.body.code, 'file_too_large');
    const sneaky = await call('POST', `/units/${unit.id}/media/upload-url`, { name: '../a.mp4', contentType: 'video/mp4', size: 10 });
    assert.equal(sneaky.body.code, 'invalid_filename');
    const post = (await call('POST', '/units', {
      occasionKey: 'card:s1', channel: 'alexey-linkedin', title: 'Text post', body: 'Hello', plannedDate: addDays(today, 5),
    })).body.unit;
    const wrong = await call('POST', `/units/${post.id}/media/upload-url`, { name: 'a.mp4', contentType: 'video/mp4', size: 10 });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.code, 'not_video_channel');
  });

  it('attaches only what landed in the bucket, then serves signed playback URLs', async () => {
    const unit = await short();
    const { key } = (await call('POST', `/units/${unit.id}/media/upload-url`, { name: 'clip.mov', contentType: 'video/quicktime', size: 5000 })).body;
    const { key: posterKey } = (await call('POST', `/units/${unit.id}/media/upload-url`, { kind: 'poster', name: 'poster.jpg', contentType: 'image/jpeg', size: 300 })).body;

    const missing = await call('PUT', `/units/${unit.id}/media`, { key, name: 'clip.mov', contentType: 'video/quicktime', size: 5000 });
    assert.equal(missing.status, 409);
    assert.equal(missing.body.code, 'upload_missing');

    objects.set(key, { size: 4000, contentType: 'video/quicktime' });
    const partial = await call('PUT', `/units/${unit.id}/media`, { key, name: 'clip.mov', contentType: 'video/quicktime', size: 5000 });
    assert.equal(partial.body.code, 'upload_incomplete');

    const foreign = await call('PUT', `/units/${unit.id}/media`, { key: 'promotion-media/other/x/clip.mov', name: 'clip.mov', contentType: 'video/quicktime' });
    assert.equal(foreign.body.code, 'invalid_media_key');

    objects.set(key, { size: 5000, contentType: 'video/quicktime' });
    objects.set(posterKey, { size: 300, contentType: 'image/jpeg' });
    const attached = await call('PUT', `/units/${unit.id}/media`, {
      key, name: 'clip.mov', contentType: 'video/quicktime', size: 5000, durationSec: 42.456, width: 1080, height: 1920, posterKey, version: unit.version,
    });
    assert.equal(attached.status, 200, JSON.stringify(attached.body));
    const media = attached.body.unit.media;
    assert.equal(media.key, key);
    assert.equal(media.size, 5000);
    assert.equal(media.durationSec, 42.46);
    assert.equal(media.width, 1080);
    assert.equal(media.posterKey, posterKey);
    assert.equal(attached.body.unit.version, unit.version + 1);

    signed.length = 0;
    const playback = await call('GET', `/units/${unit.id}/media`);
    assert.equal(playback.status, 200);
    assert.equal(playback.body.url, `https://s3.test/get/${key}`);
    assert.equal(playback.body.posterUrl, `https://s3.test/get/${posterKey}`);
    const download = signed.find((entry) => String(entry.input.ResponseContentDisposition || '').startsWith('attachment'));
    assert.ok(download, 'a download URL with an attachment disposition');
    assert.match(String(download.input.ResponseContentDisposition), /clip\.mov/);
  });

  it('needs the video before approval, and a new video withdraws it', async () => {
    const unit = await short();
    const early = await call('POST', `/units/${unit.id}/approve`, { version: unit.version });
    assert.equal(early.status, 409);
    assert.equal(early.body.code, 'video_missing');

    const { key } = (await call('POST', `/units/${unit.id}/media/upload-url`, { name: 'a.mp4', contentType: 'video/mp4', size: 10 })).body;
    objects.set(key, { size: 10, contentType: 'video/mp4' });
    const attached = (await call('PUT', `/units/${unit.id}/media`, { key, name: 'a.mp4', contentType: 'video/mp4' })).body.unit;
    const approved = (await call('POST', `/units/${unit.id}/approve`, { version: attached.version })).body.unit;
    assert.equal(approved.status, 'approved');

    const { key: second } = (await call('POST', `/units/${unit.id}/media/upload-url`, { name: 'b.mp4', contentType: 'video/mp4', size: 20 })).body;
    objects.set(second, { size: 20, contentType: 'video/mp4' });
    const replaced = (await call('PUT', `/units/${unit.id}/media`, { key: second, name: 'b.mp4', contentType: 'video/mp4' })).body.unit;
    assert.equal(replaced.status, 'draft');
    assert.equal(replaced.approval, undefined);
  });

  it('records each platform by hand and is published once all three are out', async () => {
    const unit = await short();
    const { key } = (await call('POST', `/units/${unit.id}/media/upload-url`, { name: 'a.mp4', contentType: 'video/mp4', size: 10 })).body;
    objects.set(key, { size: 10, contentType: 'video/mp4' });
    let current = (await call('PUT', `/units/${unit.id}/media`, { key, name: 'a.mp4', contentType: 'video/mp4' })).body.unit;
    current = (await call('POST', `/units/${unit.id}/approve`, { version: current.version })).body.unit;

    const bad = await call('POST', `/units/${unit.id}/published`, { platform: 'vine', url: 'https://vine.co/x' });
    assert.equal(bad.body.code, 'invalid_platform');
    const notUrl = await call('POST', `/units/${unit.id}/published`, { platform: 'tiktok', url: 'javascript:alert(1)' });
    assert.equal(notUrl.body.code, 'invalid_url');

    current = (await call('POST', `/units/${unit.id}/published`, { platform: 'tiktok', url: 'https://www.tiktok.com/@x/video/1', version: current.version })).body.unit;
    current = (await call('POST', `/units/${unit.id}/published`, { platform: 'instagram', url: 'https://www.instagram.com/reel/abc/' })).body.unit;
    assert.equal(current.status, 'approved');
    current = (await call('POST', `/units/${unit.id}/published`, { platform: 'youtube', url: 'https://youtube.com/shorts/xyz' })).body.unit;
    assert.equal(current.status, 'published');
    assert.deepEqual(Object.keys(current.publishedUrls).sort(), ['instagram', 'tiktok', 'youtube']);
    assert.equal(current.publishedWithoutApproval, undefined);

    current = (await call('POST', `/units/${unit.id}/published`, { platform: 'youtube', url: '' })).body.unit;
    assert.equal(current.status, 'approved', 'clearing a link takes it back to approved');
    assert.equal(current.publishedUrls.youtube, undefined);
  });
});
