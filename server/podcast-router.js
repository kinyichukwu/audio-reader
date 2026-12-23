/**
 * server/podcast-router.js — Private local/LAN Podcast RSS 2.0 feed (/api/podcast.xml)
 * exposing finished audiobook jobs for Apple Podcasts, Overcast, Pocket Casts, etc.
 */

import express from 'express';
import { stat } from 'node:fs/promises';
import { FAST_SAMPLE_RATE } from './fast-tts.js';
import { getLanIp, PORT } from './config.js';

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function computeExactWavLength(job, silenceMs = 150) {
  const readyChunks = Array.isArray(job.chunks) ? job.chunks.filter(Boolean) : [];
  if (!readyChunks.length) return 44;
  const sampleRate = readyChunks[0].sampleRate || job.sampleRate || FAST_SAMPLE_RATE;
  const silenceSamples = Math.max(0, Math.round((silenceMs / 1000) * sampleRate));
  const silenceBytesPerGap = silenceSamples * 2;
  let totalDataBytes = 0;
  for (let i = 0; i < readyChunks.length; i++) {
    totalDataBytes += readyChunks[i].dataBytes || 0;
    if (silenceBytesPerGap > 0 && i < readyChunks.length - 1) {
      totalDataBytes += silenceBytesPerGap;
    }
  }
  return 44 + totalDataBytes;
}

export function createPodcastRouter({ jobsService, getCapabilities, port = PORT }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    try {
      const capabilities = getCapabilities?.() || { ffmpeg: false };
      const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
      const host = req.get('host') || `${getLanIp() || 'localhost'}:${port}`;
      const baseUrl = `${proto}://${host}`;
      const feedUrl = `${baseUrl}/api/podcast.xml`;

      const doneJobs = Array.from(jobsService.jobs.values())
        .filter((j) => j.status === 'done' && (j.completed || 0) > 0)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      const itemsXml = await Promise.all(
        doneJobs.map(async (job) => {
          if (!job.mp3Path && job.mp3Promise) {
            // Do not hang RSS clients waiting on a multi-minute ffmpeg encode;
            // wait briefly for nearly-done files and otherwise estimate length.
            let timer;
            await Promise.race([
              job.mp3Promise.catch(() => null),
              new Promise((resolve) => {
                timer = setTimeout(() => resolve(null), 150);
                timer.unref?.();
              }),
            ]);
            clearTimeout(timer);
          }

          const fmt = job.mp3Path || capabilities.ffmpeg ? 'mp3' : 'wav';
          const mimeType = fmt === 'mp3' ? 'audio/mpeg' : 'audio/wav';
          const enclosureUrl = `${baseUrl}/api/jobs/${encodeURIComponent(job.id)}/download?format=${fmt}&inline=1`;

          let byteLength = 0;
          if (fmt === 'mp3' && job.mp3Path) {
            try {
              const st = await stat(job.mp3Path);
              byteLength = st.size;
            } catch {
              byteLength = 0;
            }
          } else if (fmt === 'wav') {
            byteLength = computeExactWavLength(job, 150);
          }
          if (!byteLength) {
            byteLength = Math.max(1024, Math.round((job.totalAudioSec || 1) * 12000));
          }

          const cleanTitle =
            String(job.title || 'Untitled')
              .replace(/\.(pdf|epub)$/i, '')
              .trim() || 'Untitled';
          const durationSec = Math.max(0, Math.round(job.totalAudioSec || 0));
          const pubDate = new Date(job.finishedAt || job.createdAt || Date.now()).toUTCString();
          const desc = `${cleanTitle} (${job.engine || 'kokoro'} · voice ${job.voice || 'af_heart'})`;

          return [
            '    <item>',
            `      <title>${escapeXml(cleanTitle)}</title>`,
            `      <guid isPermaLink="false">${escapeXml(job.id)}</guid>`,
            `      <pubDate>${escapeXml(pubDate)}</pubDate>`,
            `      <description>${escapeXml(desc)}</description>`,
            `      <enclosure url="${escapeXml(enclosureUrl)}" length="${byteLength}" type="${mimeType}" />`,
            `      <itunes:duration>${durationSec}</itunes:duration>`,
            '    </item>',
          ].join('\n');
        }),
      );

      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">',
        '  <channel>',
        '    <title>Auditory Architect Library</title>',
        `    <link>${escapeXml(baseUrl)}</link>`,
        '    <description>Personal local audiobooks synthesized by Auditory Architect.</description>',
        '    <language>en-us</language>',
        `    <atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml" />`,
        '    <itunes:author>Auditory Architect</itunes:author>',
        '    <itunes:explicit>false</itunes:explicit>',
        ...itemsXml,
        '  </channel>',
        '</rss>',
      ].join('\n');

      res.set('Content-Type', 'application/rss+xml; charset=utf-8');
      res.set('Cache-Control', 'no-cache');
      res.send(xml);
    } catch (err) {
      console.error('[server] GET /api/podcast.xml error:', err);
      res.status(500).type('text/plain').send('Failed to generate podcast RSS feed');
    }
  });

  return router;
}
