/**
 * server/annotations-router.js — Express router for sentence-level bookmarks,
 * highlights, and notes (/api/annotations) persisted per document.
 */

import express from 'express';
import { isValidId } from './store.js';

const VALID_KINDS = new Set(['bookmark', 'highlight', 'note']);

export function createAnnotationsRouter(store) {
  const router = express.Router();

  router.get('/:docId', async (req, res) => {
    if (!isValidId(req.params.docId)) {
      return res.status(400).json({ error: 'Invalid document id' });
    }
    try {
      const { items, deletedIds } = await store.getAnnotationsDoc(req.params.docId);
      res.json({ annotations: items, deletedIds });
    } catch (err) {
      console.error('[server] GET /api/annotations/:docId error:', err);
      res.status(500).json({ error: 'Failed to read annotations' });
    }
  });

  router.put('/:docId/:id', async (req, res) => {
    if (!isValidId(req.params.docId) || !isValidId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid document or annotation id' });
    }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Annotation object body is required.' });
    }
    if (body.kind !== undefined && (typeof body.kind !== 'string' || !VALID_KINDS.has(body.kind))) {
      return res.status(400).json({ error: 'Invalid annotation kind.' });
    }
    if (
      body.sentenceIndex !== undefined &&
      (typeof body.sentenceIndex !== 'number' || !Number.isFinite(body.sentenceIndex) || body.sentenceIndex < 0)
    ) {
      return res.status(400).json({ error: 'Field "sentenceIndex" must be a non-negative number.' });
    }

    try {
      const saved = await store.upsertAnnotation(req.params.docId, {
        ...body,
        docId: req.params.docId,
        id: req.params.id,
      });
      res.json(saved);
    } catch (err) {
      console.error('[server] PUT /api/annotations/:docId/:id error:', err);
      res.status(500).json({ error: 'Failed to save annotation' });
    }
  });

  router.delete('/:docId/:id', async (req, res) => {
    if (!isValidId(req.params.docId) || !isValidId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid document or annotation id' });
    }
    try {
      const result = await store.deleteAnnotation(req.params.docId, req.params.id);
      res.json(result);
    } catch (err) {
      console.error('[server] DELETE /api/annotations/:docId/:id error:', err);
      res.status(500).json({ error: 'Failed to delete annotation' });
    }
  });

  return router;
}
