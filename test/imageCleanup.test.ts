// Cloudinary cleanup: inline delete first, queue what fails, retry in a job,
// and delete uploads that were never saved. Cloudinary is mocked; the two
// tables are in memory, with the real filters evaluated by sift.
import sift from 'sift';

type Row = Record<string, any>;
const cleanup: Row[] = [];
const uploads: Row[] = [];
let nextId = 1;

const set = (row: Row, update: Row) => {
  for (const [k, v] of Object.entries(update.$set ?? {})) row[k] = v;
  for (const k of Object.keys(update.$unset ?? {})) delete row[k];
  for (const [k, v] of Object.entries(update.$inc ?? {})) row[k] = (row[k] ?? 0) + (v as number);
};
const query = (rows: Row[], filter: Row) => {
  let out = rows.filter(sift(filter));
  const chain: any = {
    sort: () => { out = [...out].sort((a, b) => a.createdAt - b.createdAt); return chain; },
    limit: (n: number) => { out = out.slice(0, n); return chain; },
    select: () => chain,
    lean: async () => out.map((r) => ({ ...r })),
  };
  return chain;
};

jest.mock('cloudinary', () => ({ v2: { api: { delete_resources: jest.fn() }, uploader: { upload: jest.fn() } } }));
jest.mock('../src/models/imageCleanup', () => ({
  ImageCleanup: {
    find: (f: Row) => query(cleanup, f),
    bulkWrite: async (ops: Row[]) => {
      for (const { updateOne } of ops) {
        const row = cleanup.find(sift(updateOne.filter));
        if (row) set(row, { $set: updateOne.update.$set, $inc: updateOne.update.$inc, $unset: updateOne.update.$unset });
        else if (updateOne.upsert) {
          const fresh: Row = { ...updateOne.update.$setOnInsert, createdAt: nextId++ };
          set(fresh, updateOne.update);
          cleanup.push(fresh);
        }
      }
    },
  },
  ImageUpload: {
    find: (f: Row) => query(uploads, f),
    create: async (doc: Row) => { uploads.push({ _id: nextId++, createdAt: new Date(), ...doc }); },
    deleteMany: async (f: Row) => {
      const keep = uploads.filter((r) => !sift(f)(r));
      uploads.length = 0;
      uploads.push(...keep);
    },
  },
}));
const inUse = { property: [] as Row[], review: [] as Row[], settings: [] as Row[], user: [] as Row[] };
jest.mock('../src/models/property', () => ({ __esModule: true, default: { find: (f: Row) => query(inUse.property, f) } }));
jest.mock('../src/models/propertyReview', () => ({ __esModule: true, default: { find: (f: Row) => query(inUse.review, f) } }));
jest.mock('../src/models/userSettings', () => ({ __esModule: true, default: { find: (f: Row) => query(inUse.settings, f) } }));
jest.mock('../src/models/user', () => ({ __esModule: true, default: { find: (f: Row) => query(inUse.user, f) } }));

import { v2 as cloudinary } from 'cloudinary';
import {
  deleteFromCloudinary, markImagesAttached, publicIdsOf, queueImageDeletion, uploadToCloudinary,
} from '../src/services/misc/image.service';
import { MAX_ATTEMPTS, processCleanupQueue, runImageCleanup, sweepAbandonedUploads } from '../src/services/imageCleanup.service';

const del = cloudinary.api.delete_resources as unknown as jest.Mock;
const upload = cloudinary.uploader.upload as unknown as jest.Mock;
const url = (id: string) => `https://res.cloudinary.com/demo/image/upload/v1760977246/${id}.jpg`;
const allDeleted = async (ids: string[]) => ({ deleted: Object.fromEntries(ids.map((id) => [id, 'deleted'])) });
const NOW = new Date('2026-11-22T12:00:00Z');

beforeEach(() => {
  cleanup.length = 0;
  uploads.length = 0;
  Object.values(inUse).forEach((a) => (a.length = 0));
  jest.clearAllMocks();
  del.mockImplementation(allDeleted);
});

describe('inline delete', () => {
  it('deletes and queues nothing when Cloudinary answers', async () => {
    await expect(deleteFromCloudinary([url('properties/house/a'), url('properties/house/b')], 'admin_delete'))
      .resolves.toEqual({ deleted: 2, queued: 0 });
    expect(del).toHaveBeenCalledWith(['properties/house/a', 'properties/house/b'], { resource_type: 'image' });
    expect(cleanup).toEqual([]);
  });

  it('queues everything when Cloudinary throws, and does not throw itself', async () => {
    del.mockRejectedValue({ error: { message: 'Rate Limit Exceeded', http_code: 420 } });
    await expect(deleteFromCloudinary([url('a'), url('b')], 'admin_delete')).resolves.toEqual({ deleted: 0, queued: 2 });
    expect(cleanup.map((r) => [r.publicId, r.status, r.reason, r.attempts, r.lastError]))
      .toEqual([['a', 'pending', 'admin_delete', 0, 'Rate Limit Exceeded'], ['b', 'pending', 'admin_delete', 0, 'Rate Limit Exceeded']]);
  });

  it('queues only the ids Cloudinary did not delete; not_found counts as gone', async () => {
    del.mockResolvedValue({ deleted: { a: 'deleted', b: 'not_found', c: 'error' } });
    await deleteFromCloudinary(['a', 'b', 'c'], 'replaced');
    expect(cleanup.map((r) => r.publicId)).toEqual(['c']);
  });

  it('skips blanks and URLs it cannot read, and dedupes', () => {
    expect(publicIdsOf([url('x'), url('x'), '', null, undefined, 'https://example.com/pic.jpg'])).toEqual(['x']);
  });

  it('queueing the same image twice keeps one row', async () => {
    await queueImageDeletion(['a'], 'admin_delete');
    await queueImageDeletion([url('a')], 'owner_delete');
    expect(cleanup).toHaveLength(1);
  });
});

describe('cleanup job: queue', () => {
  it('deletes 250 queued ids in 3 calls of at most 100', async () => {
    await queueImageDeletion(Array.from({ length: 250 }, (_, i) => `img${i}`), 'admin_delete');
    const r = await processCleanupQueue(NOW);
    expect(del).toHaveBeenCalledTimes(3);
    expect(del.mock.calls.map((c) => c[0].length)).toEqual([100, 100, 50]);
    expect(r).toEqual({ deleted: 250, retrying: 0, failed: 0 });
    expect(cleanup.every((row) => row.status === 'done' && row.finishedAt === NOW)).toBe(true);
  });

  it('retries a failing id and marks it failed after 5 attempts', async () => {
    await queueImageDeletion(['stuck'], 'admin_delete');
    del.mockRejectedValue(new Error('cloudinary down'));
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      expect(await processCleanupQueue(NOW)).toEqual({ deleted: 0, retrying: 1, failed: 0 });
      expect(cleanup[0]).toMatchObject({ status: 'pending', attempts: i, lastError: 'cloudinary down' });
    }
    expect(await processCleanupQueue(NOW)).toEqual({ deleted: 0, retrying: 0, failed: 1 });
    expect(cleanup[0]).toMatchObject({ status: 'failed', attempts: 5 });
    // A failed row is not picked up again.
    del.mockClear();
    await processCleanupQueue(NOW);
    expect(del).not.toHaveBeenCalled();
  });
});

describe('cleanup job: uploads that were never saved', () => {
  beforeEach(() => {
    upload.mockImplementation(async (_data: string, opts: Row) => ({
      public_id: `${opts.folder}/${opts.public_id}`, secure_url: url(`${opts.folder}/${opts.public_id}`),
    }));
  });

  it('records every upload as pending', async () => {
    const u = await uploadToCloudinary(Buffer.from('x'), 'propTriz/review', 'r1');
    expect(uploads).toEqual([expect.objectContaining({ publicId: 'propTriz/review/r1', url: u })]);
  });

  it('deletes a pending upload older than an hour', async () => {
    await uploadToCloudinary(Buffer.from('x'), 'propTriz/review', 'old');
    uploads[0].createdAt = new Date(NOW.getTime() - 61 * 60_000);
    await uploadToCloudinary(Buffer.from('x'), 'propTriz/review', 'fresh');
    uploads[1].createdAt = new Date(NOW.getTime() - 10 * 60_000);

    const r = await runImageCleanup(NOW);
    expect(r).toMatchObject({ abandoned: 1, keptInUse: 0, deleted: 1 });
    expect(del).toHaveBeenCalledWith(['propTriz/review/old'], { resource_type: 'image' });
    expect(uploads.map((u) => u.publicId)).toEqual(['propTriz/review/fresh']);
  });

  it('never deletes an upload that was marked attached', async () => {
    const u = await uploadToCloudinary(Buffer.from('x'), 'properties/house', 'p-1');
    await markImagesAttached([u]);
    expect(uploads).toEqual([]);
    const r = await runImageCleanup(new Date(NOW.getTime() + 3 * 3600_000));
    expect(r).toMatchObject({ abandoned: 0, deleted: 0 });
    expect(del).not.toHaveBeenCalled();
  });

  it('keeps an old upload that a listing does use, even if the caller forgot to mark it', async () => {
    const u = await uploadToCloudinary(Buffer.from('x'), 'properties/house', 'p-2');
    uploads[0].createdAt = new Date(NOW.getTime() - 2 * 3600_000);
    inUse.property.push({ images: [u], banner: u });
    expect(await sweepAbandonedUploads(NOW)).toEqual({ abandoned: 0, keptInUse: 1 });
    expect(cleanup).toEqual([]);
    expect(uploads).toEqual([]);
  });
});
