import express from 'express';
import supertest from 'supertest';
import createDraftRouter, { ensureDraftIndexes } from '../src/routes/drafts';

describe('shared draft rooms', () => {
  let rooms: Map<string, Record<string, unknown>>;
  let duplicateInserts: number;

  // An in-memory stand-in for the Mongo operations the route uses.
  const drafts = {
    insertOne: jest.fn(async (room) => {
      if (duplicateInserts > 0 || rooms.has(room._id)) {
        duplicateInserts -= 1;
        throw Object.assign(new Error('duplicate key'), { code: 11000 });
      }
      rooms.set(room._id, { ...room });
      return { insertedId: room._id };
    }),
    findOne: jest.fn(async ({ _id }) => (rooms.has(_id) ? { ...rooms.get(_id) } : null)),
    findOneAndReplace: jest.fn(async ({ _id, version }, replacement) => {
      const room = rooms.get(_id);
      if (!room || room.version !== version) return null;
      const updated = { ...replacement, _id };
      rooms.set(_id, updated);
      return { ...updated };
    }),
  };

  const app = express();
  app.use(express.json());
  app.use('/drafts', createDraftRouter({ collection: () => drafts }));
  const request = supertest(app);

  const create = (draft: unknown = { status: 'lobby', seats: [{ id: 'host', name: 'Host' }] }) =>
    request.post('/drafts').send({ accessKey: 'test-key', draft });

  beforeEach(() => {
    process.env.ACCESS_KEY = 'test-key';
    rooms = new Map();
    duplicateInserts = 0;
    jest.clearAllMocks();
  });

  it('creates a room with a readable code and version 1', async () => {
    const response = await create().expect(200);

    expect(response.body.draft).toEqual({
      code: expect.stringMatching(/^[A-HJ-NP-Z2-9]{6}$/),
      version: 1,
      status: 'lobby',
      seats: [{ id: 'host', name: 'Host' }],
    });
  });

  it('tries another code when the first one is taken', async () => {
    duplicateInserts = 1;

    await create().expect(200);

    expect(drafts.insertOne).toHaveBeenCalledTimes(2);
  });

  it('reads a room by its code, case-insensitively', async () => {
    const { code } = (await create().expect(200)).body.draft;

    const response = await request
      .get(`/drafts/${code.toLowerCase()}`)
      .query({ accessKey: 'test-key' })
      .expect(200);

    expect(response.body.draft).toMatchObject({ code, version: 1, status: 'lobby' });
    await request.get('/drafts/NOPE22').query({ accessKey: 'test-key' }).expect(404);
  });

  it('saves a change based on the current version and bumps the version', async () => {
    const { code } = (await create().expect(200)).body.draft;

    const response = await request
      .put(`/drafts/${code}`)
      .send({ accessKey: 'test-key', draft: { code, version: 1, status: 'drafting', seats: [] } })
      .expect(200);

    expect(response.body.draft).toEqual({ code, version: 2, status: 'drafting', seats: [] });
  });

  it('rejects a change based on an old version and returns the current room', async () => {
    const { code } = (await create().expect(200)).body.draft;
    await request
      .put(`/drafts/${code}`)
      .send({ accessKey: 'test-key', draft: { version: 1, status: 'drafting' } })
      .expect(200);

    const response = await request
      .put(`/drafts/${code}`)
      .send({ accessKey: 'test-key', draft: { version: 1, status: 'complete' } })
      .expect(409);

    expect(response.body.draft).toEqual({ code, version: 2, status: 'drafting' });
  });

  it('answers 404 for a missing room and 400 without a version', async () => {
    await request
      .put('/drafts/NOPE22')
      .send({ accessKey: 'test-key', draft: { version: 1 } })
      .expect(404);
    await request
      .put('/drafts/NOPE22')
      .send({ accessKey: 'test-key', draft: { status: 'lobby' } })
      .expect(400);
  });

  it('keeps an open room for 12 hours after its last change', async () => {
    const before = Date.now();
    const { code } = (await create().expect(200)).body.draft;

    const { expiresAt } = rooms.get(code) as { expiresAt: Date };
    const lifetime = expiresAt.getTime() - before;
    expect(lifetime).toBeGreaterThanOrEqual(12 * 60 * 60 * 1000);
    expect(lifetime).toBeLessThan(12 * 60 * 60 * 1000 + 5000);
  });

  it('removes a finished draft 15 minutes after the last pick', async () => {
    const { code } = (await create().expect(200)).body.draft;
    const before = Date.now();

    const response = await request
      .put(`/drafts/${code}`)
      .send({ accessKey: 'test-key', draft: { version: 1, status: 'complete' } })
      .expect(200);

    expect(response.body.draft).not.toHaveProperty('expiresAt');
    const { expiresAt } = rooms.get(code) as { expiresAt: Date };
    const lifetime = expiresAt.getTime() - before;
    expect(lifetime).toBeGreaterThanOrEqual(15 * 60 * 1000);
    expect(lifetime).toBeLessThan(15 * 60 * 1000 + 5000);
  });

  it('expires rooms by their expiry time and drops the old index', async () => {
    const createIndex = jest.fn(async () => 'expiresAt_1');
    const dropIndex = jest.fn(async () => {
      throw new Error('index not found');
    });

    await ensureDraftIndexes({ collection: () => ({ createIndex, dropIndex }) });

    expect(createIndex).toHaveBeenCalledWith({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    expect(dropIndex).toHaveBeenCalledWith('updatedAt_1');
  });

  it('requires the access key', async () => {
    await request.post('/drafts').send({ accessKey: 'wrong', draft: {} }).expect(401);
    await request.get('/drafts/ABCDEF').query({ accessKey: 'wrong' }).expect(401);
    await request.put('/drafts/ABCDEF').send({ accessKey: 'wrong', draft: {} }).expect(401);
    expect(drafts.insertOne).not.toHaveBeenCalled();
  });
});
