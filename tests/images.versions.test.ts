import express from 'express';
import supertest from 'supertest';
import createImagesRouter from '../src/routes/images';

describe('cover image versions', () => {
  const find = jest.fn(() => ({
    toArray: async () => [{ _id: 'upload-1', cardUuid: 'a', face: 0 }],
  }));
  const app = express();
  app.use(express.json());
  app.use('/images', createImagesRouter({ collection: () => ({ find }) }));
  const request = supertest(app);

  beforeEach(() => {
    process.env.ACCESS_KEY = 'test-key';
  });

  it('returns the upload of each stored image without its data', async () => {
    const response = await request
      .post('/images/versions')
      .send({ accessKey: 'test-key', cardUuids: ['a', 'b'] })
      .expect(200);

    expect(response.body).toEqual({ versions: [{ cardUuid: 'a', face: 0, version: 'upload-1' }] });
    expect(find).toHaveBeenCalledWith(
      { cardUuid: { $in: ['a', 'b'] } },
      { projection: { _id: 1, cardUuid: 1, face: 1 } },
    );
  });

  it('requires the access key and a list of ids', async () => {
    await request
      .post('/images/versions')
      .send({ cardUuids: ['a'] })
      .expect(401);
    await request
      .post('/images/versions')
      .send({ accessKey: 'test-key', cardUuids: [{ $ne: null }] })
      .expect(400);
  });
});
