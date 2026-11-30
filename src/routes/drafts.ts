import express from 'express';
import { randomInt } from 'crypto';

// Shared draft rooms for the renderer's draft simulator. The server only stores the room; the
// clients run the draft (bots, passing packs). Every write names the version it was based on, so
// two players picking at the same time can't overwrite each other: the second gets a 409 with the
// current room and applies its pick again.

const COLLECTION_NAME = 'drafts';
// No 0/O or 1/I, so a code read out loud or copied by hand stays unambiguous.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const MAX_CODE_ATTEMPTS = 5;
// Every save sets `expiresAt`, and a TTL index removes the room once that time has passed
// (MongoDB checks about once a minute). A finished draft only stays long enough for the other
// players' clients, which poll every few seconds, to fetch the final picks.
const ROOM_LIFETIME_MS = 12 * 60 * 60 * 1000;
const FINISHED_ROOM_LIFETIME_MS = 15 * 60 * 1000;
// The first version of this route expired rooms by `updatedAt` instead.
const LEGACY_INDEX = 'updatedAt_1';
const DUPLICATE_KEY = 11000;

const createCode = () =>
  Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join(
    '',
  );

const normalizeCode = (code) => String(code).trim().toUpperCase();

const SERVER_FIELDS = ['_id', 'code', 'version', 'expiresAt', 'updatedAt'];

const withoutFields = (value, fields) =>
  Object.fromEntries(Object.entries(value).filter(([field]) => !fields.includes(field)));

const toResponse = (room) => ({
  ...withoutFields(room, ['_id', 'expiresAt', 'updatedAt']),
  code: room._id,
});

const expiresAtFor = (draft) =>
  new Date(
    Date.now() + (draft.status === 'complete' ? FINISHED_ROOM_LIFETIME_MS : ROOM_LIFETIME_MS),
  );

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The stored room is whatever the client sends, minus the fields the server owns.
const roomData = (draft) => withoutFields(draft, SERVER_FIELDS);

export const ensureDraftIndexes = async (dbase) => {
  const drafts = dbase.collection(COLLECTION_NAME);
  await drafts.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  // Missing when the database never ran the first version; nothing to drop then.
  await drafts.dropIndex(LEGACY_INDEX).catch(() => undefined);
};

const createDraftRouter = (dbase) => {
  const draftRouter = express.Router();
  const collection = () => dbase.collection(COLLECTION_NAME);

  draftRouter.post('/', async (req, res) => {
    if (req.body.accessKey !== process.env.ACCESS_KEY) {
      res.sendStatus(401);
      return;
    }
    if (!isPlainObject(req.body.draft)) {
      res.sendStatus(400);
      return;
    }

    try {
      for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt += 1) {
        const room = {
          ...roomData(req.body.draft),
          _id: createCode(),
          version: 1,
          expiresAt: expiresAtFor(req.body.draft),
        };
        try {
          // eslint-disable-next-line no-await-in-loop
          await collection().insertOne(room);
          res.send({ draft: toResponse(room) });
          return;
        } catch (err) {
          if (err?.code !== DUPLICATE_KEY) throw err;
        }
      }
      res.sendStatus(503);
    } catch (err) {
      console.log(err);
      res.sendStatus(500);
    }
  });

  draftRouter.get('/:code', async (req, res) => {
    if (req.query.accessKey !== process.env.ACCESS_KEY) {
      res.sendStatus(401);
      return;
    }

    try {
      const room = await collection().findOne({ _id: normalizeCode(req.params.code) });
      if (!room) {
        res.sendStatus(404);
        return;
      }
      res.send({ draft: toResponse(room) });
    } catch (err) {
      console.log(err);
      res.sendStatus(500);
    }
  });

  draftRouter.put('/:code', async (req, res) => {
    if (req.body.accessKey !== process.env.ACCESS_KEY) {
      res.sendStatus(401);
      return;
    }
    const { draft } = req.body;
    if (!isPlainObject(draft) || !Number.isInteger(draft.version)) {
      res.sendStatus(400);
      return;
    }

    try {
      const code = normalizeCode(req.params.code);
      const updated = await collection().findOneAndReplace(
        { _id: code, version: draft.version },
        { ...roomData(draft), version: draft.version + 1, expiresAt: expiresAtFor(draft) },
        { returnDocument: 'after' },
      );
      if (updated) {
        res.send({ draft: toResponse(updated) });
        return;
      }

      const current = await collection().findOne({ _id: code });
      if (!current) {
        res.sendStatus(404);
        return;
      }
      res.status(409).send({ draft: toResponse(current) });
    } catch (err) {
      console.log(err);
      res.sendStatus(500);
    }
  });

  return draftRouter;
};

export default createDraftRouter;
