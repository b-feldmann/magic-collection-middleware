import express from 'express';
import supertest from 'supertest';
import createCardImagesRouter, { selectImagesToRemove } from '../src/routes/cardImages';

const ID_A = '11111111-1111-5111-8111-111111111111';
const ID_B = '22222222-2222-5222-8222-222222222222';
const ID_C = '33333333-3333-5333-8333-333333333333';
const HOUR = 60 * 60 * 1000;
const MEGABYTE = 1024 * 1024;

const jpeg = (size = 100) => {
  const data = Buffer.alloc(size);
  data.set([0xff, 0xd8, 0xff]);
  return data;
};

describe('card images', () => {
  // An in-memory stand-in for the Mongo operations the route uses.
  let images: Map<string, { _id: string; data: unknown; size: number; lastUsed: Date }>;

  const matches = ({ _id }, id) =>
    typeof _id === 'string' ? _id === id : (_id.$in?.includes(id) ?? _id.$ne !== id);
  const select = (filter) => [...images.values()].filter((image) => matches(filter, image._id));
  const collection = {
    find: (filter) => {
      const found = select(filter);
      return {
        toArray: async () => found,
        sort: () => ({
          toArray: async () => found.sort((a, b) => a.lastUsed.getTime() - b.lastUsed.getTime()),
        }),
      };
    },
    findOne: async (filter) => select(filter)[0] ?? null,
    updateOne: async (filter, { $set }) => Object.assign(select(filter)[0] ?? {}, $set),
    updateMany: async (filter, { $set }) =>
      select(filter).forEach((image) => Object.assign(image, $set)),
    deleteMany: async (filter) => select(filter).forEach(({ _id }) => images.delete(_id)),
    replaceOne: async ({ _id }, image) => images.set(_id, { _id, ...image }),
  };

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/card-images', createCardImagesRouter({ collection: () => collection }));
  const request = supertest(app);

  const upload = (id: string, data = jpeg()) =>
    request
      .put(`/card-images/${id}`)
      .send({ accessKey: 'test-key', base64: data.toString('base64') });
  const age = (id: string, hours: number) => {
    images.get(id).lastUsed = new Date(Date.now() - hours * HOUR);
  };

  beforeEach(() => {
    process.env.ACCESS_KEY = 'test-key';
    delete process.env.CARD_IMAGE_BUDGET_MB;
    images = new Map();
  });

  it('serves an uploaded image without the access key', async () => {
    const data = jpeg(500);
    await upload(ID_A, data).expect(204);

    const response = await request.get(`/card-images/${ID_A}.jpg`).expect(200);

    expect(response.headers['content-type']).toBe('image/jpeg');
    expect(response.body.equals(data)).toBe(true);
  });

  it('answers unknown and malformed names with 404', async () => {
    await request.get(`/card-images/${ID_A}.jpg`).expect(404);
    await request.get('/card-images/nope.jpg').expect(404);
  });

  it('reports the images that are missing and keeps the others', async () => {
    await upload(ID_A).expect(204);
    age(ID_A, 100);

    const response = await request
      .post('/card-images/missing')
      .send({ accessKey: 'test-key', ids: [ID_A, ID_B] })
      .expect(200);

    expect(response.body).toEqual({ missing: [ID_B] });
    expect(Date.now() - images.get(ID_A).lastUsed.getTime()).toBeLessThan(HOUR);
  });

  it('requires the access key for writing and asking', async () => {
    await request.put(`/card-images/${ID_A}`).send({ base64: 'abc' }).expect(401);
    await request
      .post('/card-images/missing')
      .send({ ids: [ID_A] })
      .expect(401);
  });

  it('rejects anything but a JPEG of a sensible size', async () => {
    await upload(ID_A, Buffer.from('<html>')).expect(400);
    await upload('not-an-id').expect(400);
    await upload(ID_A, jpeg(MEGABYTE + 1)).expect(413);
    await request
      .post('/card-images/missing')
      .send({ accessKey: 'test-key', ids: [{ $ne: null }] })
      .expect(400);
  });

  it('removes the image unused for longest when the budget is used up', async () => {
    process.env.CARD_IMAGE_BUDGET_MB = '1';
    const size = 0.4 * MEGABYTE;
    await upload(ID_A, jpeg(size)).expect(204);
    await upload(ID_B, jpeg(size)).expect(204);
    age(ID_A, 48);
    age(ID_B, 72);

    await upload(ID_C, jpeg(size)).expect(204);

    expect([...images.keys()]).toEqual([ID_A, ID_C]);
  });

  it('refuses a new image rather than removing recently used ones', async () => {
    process.env.CARD_IMAGE_BUDGET_MB = '1';
    const size = 0.6 * MEGABYTE;
    await upload(ID_A, jpeg(size)).expect(204);

    await upload(ID_B, jpeg(size)).expect(507);

    expect([...images.keys()]).toEqual([ID_A]);
  });

  it('removes no more images than needed', () => {
    const image = (_id: string) => ({ _id, size: 10, lastUsed: new Date(0) });
    const now = 48 * HOUR;

    expect(selectImagesToRemove([image('a'), image('b')], 10, 30, now)).toEqual([]);
    expect(selectImagesToRemove([image('a'), image('b')], 10, 20, now)).toEqual(['a']);
    expect(selectImagesToRemove([], 10, 5, now)).toBeNull();
  });
});
