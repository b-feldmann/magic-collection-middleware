import express from 'express';
import { Binary } from 'mongodb';

// Finished card renders, so exports (Tabletop Simulator, PDF) don't have to draw every card again.
// The renderer draws a card in the browser and stores the JPEG under an id it derives from
// everything that shows on the card: an edited card gets a new id, so an image never goes stale.
//
// Tabletop Simulator can't send the access key, so reading an image only takes its id, which can't
// be guessed without knowing the whole card.

const COLLECTION = 'cardImages';
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_IDS = 5000;
const MAX_IMAGE_BYTES = 1024 * 1024;
const MEGABYTE = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
// The database is small (512 MB on the free plan) and also holds the cards and covers, so the
// renders get a share of it. The ones unused for longest make room for new ones.
const DEFAULT_BUDGET_MB = 150;
// The test database of the development mode lives in the same cluster.
const DEVELOPMENT_BUDGET_MB = 30;
// Images used within this time are never removed, so an export can't push out its own cards.
const PROTECTED_MS = DAY_MS;

const getBudget = () => {
  const fallback =
    process.env.NODE_ENV === 'development' ? DEVELOPMENT_BUDGET_MB : DEFAULT_BUDGET_MB;
  return (Number(process.env.CARD_IMAGE_BUDGET_MB) || fallback) * MEGABYTE;
};

interface StoredImage {
  _id: string;
  size: number;
  lastUsed: Date;
}

/**
 * The images to remove so `needed` more bytes fit into the budget, or null when that would take
 * images that are still in use. `images` are sorted by `lastUsed`, oldest first.
 */
export const selectImagesToRemove = (
  images: StoredImage[],
  needed: number,
  budget: number,
  now: number,
): string[] | null => {
  let total = images.reduce((sum, { size }) => sum + size, needed);
  const removed: string[] = [];
  for (let index = 0; total > budget; index += 1) {
    const image = images[index];
    if (!image || now - image.lastUsed.getTime() < PROTECTED_MS) return null;
    removed.push(image._id);
    total -= image.size;
  }
  return removed;
};

export const ensureCardImageIndexes = async (dbase) => {
  // Holds all the fields the budget check reads, so it never loads the images themselves.
  await dbase.collection(COLLECTION).createIndex({ lastUsed: 1, size: 1, _id: 1 });
};

const createCardImagesRouter = (dbase) => {
  const cardImagesRouter = express.Router();
  const collection = () => dbase.collection(COLLECTION);

  // Which of the given images still have to be uploaded. The others count as used.
  cardImagesRouter.post('/missing', async (req, res) => {
    if (req.body.accessKey !== process.env.ACCESS_KEY) {
      res.sendStatus(401);
      return;
    }
    const { ids } = req.body;
    if (
      !Array.isArray(ids) ||
      ids.length > MAX_IDS ||
      !ids.every((id) => typeof id === 'string' && ID.test(id))
    ) {
      res.sendStatus(400);
      return;
    }

    try {
      // Marked as used first, so none of them can be removed after it was reported as stored.
      await collection().updateMany({ _id: { $in: ids } }, { $set: { lastUsed: new Date() } });
      const stored = await collection()
        .find({ _id: { $in: ids } }, { projection: { _id: 1 } })
        .toArray();
      const storedIds = new Set(stored.map(({ _id }) => _id));
      res.send({ missing: ids.filter((id) => !storedIds.has(id)) });
    } catch (err) {
      console.log(err);
      res.sendStatus(500);
    }
  });

  cardImagesRouter.put('/:id', async (req, res) => {
    if (req.body.accessKey !== process.env.ACCESS_KEY) {
      res.sendStatus(401);
      return;
    }
    const { id } = req.params;
    const data = Buffer.from(String(req.body.base64 ?? ''), 'base64');
    const isJpeg = data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    if (!ID.test(id) || !isJpeg) {
      res.sendStatus(400);
      return;
    }
    if (data.length > MAX_IMAGE_BYTES) {
      res.sendStatus(413);
      return;
    }

    try {
      const images = await collection()
        .find({ _id: { $ne: id } }, { projection: { _id: 1, size: 1, lastUsed: 1 } })
        .sort({ lastUsed: 1, size: 1, _id: 1 })
        .toArray();
      const removed = selectImagesToRemove(images, data.length, getBudget(), Date.now());
      if (!removed) {
        res.sendStatus(507);
        return;
      }
      if (removed.length) await collection().deleteMany({ _id: { $in: removed } });
      await collection().replaceOne(
        { _id: id },
        { data: new Binary(data), size: data.length, lastUsed: new Date() },
        { upsert: true },
      );
      res.sendStatus(204);
    } catch (err) {
      console.log(err);
      res.sendStatus(500);
    }
  });

  // Public, see above. The name ends in .jpg for programs that go by the file extension.
  cardImagesRouter.get('/:file', async (req, res) => {
    const id = req.params.file.replace(/\.jpg$/, '');
    if (!ID.test(id)) {
      res.sendStatus(404);
      return;
    }

    try {
      const image = await collection().findOne({ _id: id });
      if (!image) {
        res.sendStatus(404);
        return;
      }
      // Keeps the cards of tables that are still played; once a day is enough for that.
      if (Date.now() - image.lastUsed.getTime() > DAY_MS) {
        await collection().updateOne({ _id: id }, { $set: { lastUsed: new Date() } });
      }
      res.set('Content-Type', 'image/jpeg');
      res.set('Cache-Control', 'public, max-age=31536000, immutable');
      res.send(Buffer.from(image.data.buffer));
    } catch (err) {
      console.log(err);
      res.sendStatus(500);
    }
  });

  return cardImagesRouter;
};

export default createCardImagesRouter;
