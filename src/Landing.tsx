/**
 * Landing.tsx — Demo + onboarding page shown before the main app.
 *
 * Purpose
 * -------
 * The Vercel-hosted build is hostile to a first-time visitor: the Kokoro-82M
 * neural voice weights are ~92 MB, and each of the 14 voice embeddings adds
 * another ~500 KB. On a cold public URL the browser pulls all of that over
 * the wire before a single second of audio is synthesized, and synthesis
 * itself is compute-bound — fine on localhost, painful through a CDN.
 *
 * So the deployed site leads with THIS page: a short explainer of what the
 * product does, a copy-pasteable `git clone → npm install → npm run dev`
 * recipe, and a clearly-labelled secondary escape hatch ("Try the web demo
 * anyway") for visitors who still want to poke the real UI. Dismissal is
 * persisted in localStorage under `aa-landing-dismissed` so a returning
 * visitor is not re-prompted.
 *
 * Design trade-offs
 * -----------------
 * - This is a pure UI component. No TTS, no audio, no model interaction —
 *   rendered before any of that is touched. That keeps the cold-start
 *   payload for the landing itself tiny.
 * - Uses the <Icon /> + Tailwind tokens already established in App.tsx so
 *   the landing feels like the app rather than a detached marketing page.
 * - Copy is factual and short. No marketing adjectives, no emojis. The
 *   goal is to set expectations, not to sell.
 */

import React from 'react';
import { Icon } from './App';

/* ------------------------------------------------------------------ */
/* Config                                                               */
/* ------------------------------------------------------------------ */
// TODO: replace with the real GitHub URL before deploying.
const REPO_URL = 'https://github.com/your-org/auditory-architect';

const CLONE_STEPS: Array<{ label: string; command: string; note?: string }> = [
  {
    label: 'Clone the repository',
    command: `git clone ${REPO_URL}.git\ncd auditory-architect`,
  },
  {
    label: 'Install dependencies',
    command: 'npm install',
    note: 'Pulls React, Vite, pdf.js, kokoro-js, and transformers.js/onnxruntime-web. Roughly 650 MB in node_modules — transformers.js is the bulk of that.',
  },
  {
    label: 'Start the dev server',
    command: 'npm run dev',
    note: 'Opens on http://localhost:5173. The voice model is fetched on first use and cached by the browser for every subsequent run.',
  },
];

/* ------------------------------------------------------------------ */
/* Small building blocks                                                */
/* ------------------------------------------------------------------ */
/** A copy-to-clipboard shell block. Falls back gracefully if the Clipboard
 *  API is unavailable (older Safari, insecure contexts). */
const ShellBlock: React.FC<{ command: string }> = ({ command }) => {
  const [copied, setCopied] = React.useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable — leave the UI untouched; the user can still
      // triple-click to select and copy manually.
    }
  };

  return (
    <div className="relative rounded-xl bg-inverse-surface text-on-primary font-mono text-xs md:text-sm overflow-hidden">
      <pre className="px-4 py-3 pr-12 overflow-x-auto whitespace-pre leading-relaxed">
        {command}
      </pre>
      <button
        onClick={handleCopy}
        aria-label="Copy command"
        className="absolute top-2 right-2 w-8 h-8 rounded-full flex items-center justify-center text-on-primary/70 hover:text-on-primary hover:bg-white/10 transition-colors"
      >
        <Icon name={copied ? 'check' : 'content_copy'} className="text-[16px]" />
      </button>
    </div>
  );
};

/** A numbered step in the clone → install → run recipe. */
const Step: React.FC<{
  index: number;
  label: string;
  command: string;
  note?: string;
}> = ({ index, label, command, note }) => (
  <div className="flex gap-4">
    <div className="shrink-0 w-8 h-8 rounded-full bg-secondary-container text-on-secondary-container flex items-center justify-center font-label text-sm font-semibold">
      {index}
    </div>
    <div className="flex-1 min-w-0 space-y-2">
      <h4 className="font-headline font-semibold text-base text-on-surface">{label}</h4>
      <ShellBlock command={command} />
      {note && (
        <p className="text-xs font-label text-on-surface-variant leading-relaxed">
          {note}
        </p>
      )}
    </div>
  </div>
);

/** Feature bullet in the "what you get" grid. */
const Feature: React.FC<{ icon: string; title: string; body: string }> = ({
  icon,
  title,
  body,
}) => (
  <div className="rounded-2xl bg-surface-container-low p-5 flex gap-3">
    <div className="w-10 h-10 rounded-2xl bg-primary-container text-on-primary-container flex items-center justify-center shrink-0">
      <Icon name={icon} className="text-[20px]" />
    </div>
    <div className="min-w-0">
      <h4 className="font-headline font-semibold text-sm text-on-surface">{title}</h4>
      <p className="text-xs text-on-surface-variant mt-1 leading-relaxed">{body}</p>
    </div>
  </div>
);

/* ------------------------------------------------------------------ */
/* Landing                                                              */
/* ------------------------------------------------------------------ */
interface LandingProps {
  /** Called when the user clicks "Try the web demo anyway". The parent is
   *  responsible for persisting the dismissal flag and swapping out the
   *  landing for the real app tree. */
  onLaunch: () => void;
}

export const Landing: React.FC<LandingProps> = ({ onLaunch }) => {
  return (
    <div className="h-full overflow-auto bg-surface text-on-surface font-body">
      <div className="max-w-5xl mx-auto px-4 md:px-8 py-10 md:py-16 space-y-12 md:space-y-16">
        {/* Hero -------------------------------------------------------- */}
        <header className="space-y-5">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-primary-gradient flex items-center justify-center text-on-primary font-bold font-headline">
              A
            </div>
            <div>
              <div className="font-headline font-bold text-base leading-tight">
                Auditory Architect
              </div>
              <div className="font-label text-[11px] text-on-surface-variant -mt-0.5">
                Local neural TTS for PDFs
              </div>
            </div>
          </div>

          <h1 className="text-3xl md:text-5xl font-headline font-bold tracking-tight leading-tight">
            Turn any PDF into a downloadable audio file, on your own machine.
          </h1>
          <p className="text-base md:text-lg text-on-surface-variant max-w-2xl leading-relaxed">
            Auditory Architect runs a Kokoro-82M neural voice model entirely in
            the browser. Upload a PDF, pick one of 14 voices, and get a WAV
            back. No cloud, no accounts, no text ever leaves your device.
          </p>

          <div className="flex flex-col sm:flex-row gap-3 pt-2">
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="px-5 py-3 rounded-full bg-primary-gradient text-on-primary font-label text-sm font-semibold shadow-ambient flex items-center justify-center gap-2 hover:scale-[.98] active:scale-[.96] transition-transform"
            >
              <Icon name="code" className="text-[18px]" />
              View on GitHub
            </a>
            <button
              onClick={onLaunch}
              className="px-5 py-3 rounded-full bg-surface-container-high text-on-surface font-label text-sm font-semibold flex items-center justify-center gap-2 hover:bg-surface-container transition-colors"
            >
              Try the web demo anyway
              <Icon name="arrow_forward" className="text-[18px]" />
            </button>
          </div>
        </header>

        {/* What you get ----------------------------------------------- */}
        <section className="space-y-5">
          <div>
            <div className="font-label text-xs tracking-wide uppercase text-secondary font-semibold">
              What it does
            </div>
            <h2 className="text-2xl md:text-3xl font-headline font-bold mt-1">
              Upload a PDF. Get a WAV.
            </h2>
            <p className="text-sm md:text-base text-on-surface-variant mt-2 max-w-2xl leading-relaxed">
              One flow, start to finish: drop a PDF into the library, click
              Generate Audio File, and the whole document is synthesized to a
              single WAV you can save, sync to a phone, or play in any OS
              audio app.
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <Feature
              icon="picture_as_pdf"
              title="PDF in"
              body="Drag a PDF into the dropzone. pdf.js extracts the text client-side; the file never hits a server."
            />
            <Feature
              icon="graphic_eq"
              title="Kokoro-82M out"
              body="The Kokoro neural model synthesizes the document sentence by sentence in your browser, using WebGPU or WASM."
            />
            <Feature
              icon="record_voice_over"
              title="14 neural voices"
              body="Switch between American, British, and multilingual voices. Each is a small embedding loaded on demand."
            />
            <Feature
              icon="download"
              title="WAV download"
              body="Concatenated, gapless 24 kHz WAV written to disk. Playback happens in your native audio app, not the browser."
            />
            <Feature
              icon="lock"
              title="100% local"
              body="No cloud API, no telemetry, no account. The PDF and every byte of audio stay on your machine."
            />
            <Feature
              icon="bolt"
              title="Fast on localhost"
              body="WebGPU synthesis is real-time on a recent laptop. A 30-page document finishes in a couple of minutes."
            />
          </div>
        </section>

        {/* Run locally recipe ----------------------------------------- */}
        <section className="space-y-6">
          <div>
            <div className="font-label text-xs tracking-wide uppercase text-secondary font-semibold">
              Recommended
            </div>
            <h2 className="text-2xl md:text-3xl font-headline font-bold mt-1">
              Run it locally
            </h2>
            <p className="text-sm md:text-base text-on-surface-variant mt-2 max-w-2xl leading-relaxed">
              Three commands. You need Node 18+, npm, and Git. The model is
              fetched on first synthesis and cached by the browser from then
              on.
            </p>
          </div>
          <div className="rounded-2xl bg-surface-container-lowest shadow-ambient p-5 md:p-8 space-y-6">
            {CLONE_STEPS.map((step, i) => (
              <Step
                key={step.label}
                index={i + 1}
                label={step.label}
                command={step.command}
                note={step.note}
              />
            ))}
          </div>
        </section>

        {/* Why not the web demo --------------------------------------- */}
        <section className="rounded-2xl bg-tertiary-container/40 border border-tertiary/20 p-5 md:p-6">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-2xl bg-tertiary-container text-on-tertiary-container flex items-center justify-center shrink-0">
              <Icon name="warning" className="text-[20px]" />
            </div>
            <div className="flex-1 min-w-0 space-y-2">
              <h3 className="font-headline font-semibold text-base md:text-lg text-on-surface">
                Why not just use the web demo?
              </h3>
              <p className="text-sm text-on-surface-variant leading-relaxed">
                First use pulls <b>~92 MB of ONNX weights</b> plus{' '}
                <b>~7 MB of voice embeddings</b> across 14 files. Everything is
                cached after that, but the cold start is heavy and CDN
                latency makes it worse. Synthesis itself is compute-heavy and
                markedly faster when the page is served from{' '}
                <code className="font-mono text-[12px] px-1.5 py-0.5 rounded bg-surface-container-low">
                  localhost
                </code>
                . The web demo works, but it's meant as a preview — clone the
                repo for real use.
              </p>
            </div>
          </div>
        </section>

        {/* Final CTA --------------------------------------------------- */}
        <section className="rounded-2xl bg-primary-container/60 p-6 md:p-8 flex flex-col md:flex-row md:items-center gap-5">
          <div className="flex-1 min-w-0">
            <h3 className="font-headline font-bold text-lg md:text-xl text-on-primary-container">
              Ready to listen to your library?
            </h3>
            <p className="text-sm text-on-surface-variant mt-1 max-w-xl leading-relaxed">
              Grab the repo and run it locally for the intended experience, or
              continue to the web demo to see the UI.
            </p>
          </div>
          <div className="flex flex-col sm:flex-row gap-3 shrink-0">
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="px-5 py-2.5 rounded-full bg-primary text-on-primary font-label text-sm font-semibold flex items-center justify-center gap-2 hover:scale-[.98] transition-transform"
            >
              <Icon name="open_in_new" className="text-[18px]" />
              GitHub
            </a>
            <button
              onClick={onLaunch}
              className="px-5 py-2.5 rounded-full bg-surface-container-high text-on-surface font-label text-sm font-semibold flex items-center justify-center gap-2 hover:bg-surface-container transition-colors"
            >
              Continue to demo
              <Icon name="arrow_forward" className="text-[18px]" />
            </button>
          </div>
        </section>

        <footer className="pt-4 pb-6 text-xs font-label text-on-surface-variant text-center">
          Auditory Architect runs entirely in your browser. No backend, no
          analytics.
        </footer>
      </div>
    </div>
  );
};

export default Landing;
