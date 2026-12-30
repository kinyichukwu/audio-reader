/**
 * src/hooks/useServerCapabilities.ts — Probes /api/health on mount (with brief
 * startup retry) to discover server capabilities (macOS fastTts, MLX GPU,
 * ffmpeg) and compute the reachable phone/LAN URL for the Settings QR code.
 */

import { useEffect, useState } from 'react';
import { apiUrl, isJsonResponse } from '../api';
import type { ServerCapabilities } from '../types';

const INITIAL_CAPS: ServerCapabilities = {
  available: false,
  fastTts: false,
  mlxGpu: false,
  ffmpeg: false,
  m4b: false,
  ocr: null,
};

export function useServerCapabilities() {
  const [serverCaps, setServerCaps] = useState<ServerCapabilities>(INITIAL_CAPS);
  const [lanUrl, setLanUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const probe = async (attempt: number) => {
      try {
        const res = await fetch(apiUrl('/api/health'));
        if (!isJsonResponse(res)) throw new Error('non-json health response');
        const data = (await res.json()) as {
          lanIp?: string | null;
          fastTts?: boolean;
          mlxGpu?: boolean;
          ffmpeg?: boolean;
          m4b?: boolean;
          ocr?: ServerCapabilities['ocr'];
        };
        if (cancelled) return;
        setServerCaps({
          available: true,
          fastTts: Boolean(data.fastTts),
          mlxGpu: Boolean(data.mlxGpu),
          ffmpeg: Boolean(data.ffmpeg),
          m4b: Boolean(data.m4b),
          ocr: data.ocr ?? null,
        });

        const host = window.location.hostname;
        const isLoopback =
          host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
        if (!isLoopback) {
          setLanUrl(window.location.origin);
        } else if (data.lanIp) {
          const port = window.location.port ? `:${window.location.port}` : '';
          setLanUrl(`http://${data.lanIp}${port}`);
        }
      } catch {
        if (!cancelled && attempt < 3) {
          timer = setTimeout(() => {
            void probe(attempt + 1);
          }, 2000);
        }
      }
    };

    void probe(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  return { serverCaps, lanUrl };
}
