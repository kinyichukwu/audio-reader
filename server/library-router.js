/**
 * server/library-router.js — Express router for the shared persisted library
 * (/api/library) powering Mac ↔ Phone document and reading-position sync.
 */

import express from 'express';
import { isValidId } from './store.js';

export function createLibraryRouter(store) {
  const router = express.Router();

  router.get('/', async (_req, res) => {
    try {
      res.json(await store.listLibrary());
    } catch (err) {
      console.error('[server] GET /api/library error:', err);
      res.status(500).json({ error: 'Failed to list library' });
    }
  });

  router.get('/:id', async (req, res) => {
    if (!isValidId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid document id' });
    }
    try {
      const doc = await store.getLibraryDoc(req.params.id);
      if (!doc) return res.status(404).json({ error: 'Document not found' });
      res.json(doc);
    } catch (err) {
      console.error('[server] GET /api/library/:id error:', err);
      res.status(500).json({ error: 'Failed to read document' });
    }
  });

  router.put('/:id', async (req, res) => {
    if (!isValidId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid document id' });
    }
    const body = req.body || {};
    if (!body.name || !Array.isArray(body.textChunks)) {
      return res.status(400).json({ error: 'Fields "name" and "textChunks" (array) are required.' });
    }
    try {
      res.json(await store.putLibraryDoc({ ...body, id: req.params.id }));
    } catch (err) {
      console.error('[server] PUT /api/library/:id error:', err);
      res.status(500).json({ error: 'Failed to save document' });
    }
  });

  router.patch('/:id/progress', async (req, res) => {
    if (!isValidId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid document id' });
    }
    const { lastReadIndex, updatedAt } = req.body || {};
    if (typeof lastReadIndex !== 'number' || !Number.isFinite(lastReadIndex)) {
      return res.status(400).json({ error: 'Field "lastReadIndex" (number) is required.' });
    }
    try {
      const updated = await store.updateLibraryProgress(req.params.id, lastReadIndex, updatedAt);
      if (!updated) return res.status(404).json({ error: 'Document not found' });
      res.json(updated);
    } catch (err) {
      console.error('[server] PATCH /api/library/:id/progress error:', err);
      res.status(500).json({ error: 'Failed to update reading progress' });
    }
  });

  router.delete('/:id', async (req, res) => {
    if (!isValidId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid document id' });
    }
    try {
      await store.deleteLibraryDoc(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      console.error('[server] DELETE /api/library/:id error:', err);
      res.status(500).json({ error: 'Failed to delete document' });
    }
  });

  return router;
}
