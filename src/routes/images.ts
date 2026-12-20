import express from 'express';

const imagesRouter = express.Router();

const COLLECTION = 'images';

// Limits for proxied cover images (see GET /images/proxy).
const PROXY_TIMEOUT_MS = 15_000;
const PROXY_MAX_BYTES = 20 * 1024 * 1024;

const parseImageUrl = (value: unknown): URL | null => {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
};

const IMAGE_SIGNATURES: { type: string; offset?: number; bytes: number[] }[] = [
  { type: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { type: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] },
  { type: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] },
  { type: 'image/webp', offset: 8, bytes: [0x57, 0x45, 0x42, 0x50] },
  { type: 'image/avif', offset: 4, bytes: [0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66] },
  { type: 'image/bmp', bytes: [0x42, 0x4d] },
];

const sniffImageType = (data: Buffer): string | null =>
  IMAGE_SIGNATURES.find(({ offset = 0, bytes }) =>
    bytes.every((byte, index) => data[offset + index] === byte),
  )?.type ?? null;

export const ensureImageIndexes = async (dbase) => {
  // Answers the versions below without reading the images themselves.
  await dbase.collection(COLLECTION).createIndex({ cardUuid: 1, face: 1, _id: 1 });
};

const createImagesRouter = (dbase) => {
  // A value per stored image of the given cards that changes with every upload, so a render can
  // tell a replaced cover from the old one even when the file name is the same.
  imagesRouter.post('/versions', async (req, res) => {
    if (req.body.accessKey !== process.env.ACCESS_KEY) {
      res.sendStatus(401);
      return;
    }
    const { cardUuids } = req.body;
    if (!Array.isArray(cardUuids) || !cardUuids.every((uuid) => typeof uuid === 'string')) {
      res.sendStatus(400);
      return;
    }

    try {
      const images = await dbase
        .collection(COLLECTION)
        .find({ cardUuid: { $in: cardUuids } }, { projection: { _id: 1, cardUuid: 1, face: 1 } })
        .toArray();
      res.send({
        // Every upload inserts a new document, so its id is the version.
        versions: images.map(({ _id, cardUuid, face }) => ({
          cardUuid,
          face: Number(face),
          version: String(_id),
        })),
      });
    } catch (err) {
      console.log(err);
      res.sendStatus(500);
    }
  });

  // Fetches an external cover image for the renderer. Browsers may show an image from any host,
  // but can only read its pixels (to draw a card into a PNG or PDF) when the host allows it with
  // CORS headers, which many image hosts don't send.
  imagesRouter.get('/proxy', async (req, res) => {
    if (req.query.accessKey !== process.env.ACCESS_KEY) {
      res.sendStatus(401);
      return;
    }

    const url = parseImageUrl(req.query.url);
    if (!url) {
      res.sendStatus(400);
      return;
    }

    try {
      const response = await fetch(url, {
        headers: { Accept: 'image/*', 'User-Agent': 'Mozilla/5.0 (magic-collection-middleware)' },
        signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
      });
      if (!response.ok) {
        res.sendStatus(502);
        return;
      }
      if (Number(response.headers.get('content-length') ?? 0) > PROXY_MAX_BYTES) {
        res.sendStatus(413);
        return;
      }

      const data = Buffer.from(await response.arrayBuffer());
      if (data.length > PROXY_MAX_BYTES) {
        res.sendStatus(413);
        return;
      }
      // Some hosts send images without a content type; those are recognized by their data.
      const header = response.headers.get('content-type') ?? '';
      const contentType = header.startsWith('image/') ? header : sniffImageType(data);
      if (!contentType) {
        res.sendStatus(502);
        return;
      }
      res.set('Content-Type', contentType);
      res.set('Cache-Control', 'private, max-age=3600');
      res.send(data);
    } catch (err) {
      console.log(err);
      res.sendStatus(502);
    }
  });

  imagesRouter.get('/', async (req, res) => {
    if (req.query.accessKey !== process.env.ACCESS_KEY) {
      res.sendStatus(401);
      return;
    }

    try {
      const result = await dbase.collection(COLLECTION).findOne({
        $and: [{ cardUuid: req.query.cardUuid }, { face: parseInt(String(req.query.face), 10) }],
      });

      if (!result) {
        res.send();
        return;
      }

      res.send({ base64: result.base64 });
    } catch (err) {
      console.log(err);
      res.sendStatus(500);
    }
  });

  imagesRouter.post('/', async (req, res) => {
    if (req.body.accessKey !== process.env.ACCESS_KEY) {
      res.sendStatus(401);
      return;
    }

    try {
      const { base64, cardUuid, face } = req.body;

      await dbase.collection(COLLECTION).deleteOne({
        $and: [{ cardUuid }, { face: parseInt(face, 10) }],
      });

      await dbase.collection(COLLECTION).insertOne({ base64, cardUuid, face });

      res.send();
    } catch (err) {
      console.log(err);
      res.sendStatus(500);
    }
  });

  return imagesRouter;
};

export default createImagesRouter;
