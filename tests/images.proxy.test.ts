import express from 'express';
import supertest from 'supertest';
import createImagesRouter from '../src/routes/images';

describe('image proxy', () => {
  const app = express();
  app.use('/images', createImagesRouter({}));
  const request = (url?: string, accessKey = 'test-key') =>
    supertest(app)
      .get('/images/proxy')
      .query(url === undefined ? { accessKey } : { accessKey, url });
  const fetchMock = jest.fn();
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env.ACCESS_KEY = 'test-key';
    fetchMock.mockReset();
    global.fetch = fetchMock;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('returns the image with its content type', async () => {
    fetchMock.mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } }),
    );

    const result = await request('https://example.com/art.png')
      .buffer(true)
      .parse((res, callback) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect(result.headers['content-type']).toBe('image/png');
    expect([...result.body]).toEqual([1, 2, 3]);
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://example.com/art.png');
  });

  it('recognizes images sent without a content type by their data', async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
    fetchMock.mockResolvedValue(new Response(jpeg, { headers: { 'Content-Type': '' } }));

    const result = await request('https://example.com/art').expect(200);
    expect(result.headers['content-type']).toBe('image/jpeg');
  });

  it('rejects a wrong access key', async () => {
    await request('https://example.com/art.png', 'wrong').expect(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([undefined, 'not a url', 'file:///etc/passwd', 'ftp://example.com/art.png'])(
    'rejects %s as url',
    async (url) => {
      await request(url).expect(400);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('does not pass on responses that are not images', async () => {
    fetchMock.mockResolvedValue(
      new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }),
    );
    await request('https://example.com/page').expect(502);
  });

  it('reports failed requests', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 404 }));
    await request('https://example.com/missing.png').expect(502);

    fetchMock.mockRejectedValue(new Error('network down'));
    await request('https://example.com/art.png').expect(502);
  });
});
