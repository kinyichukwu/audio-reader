import { useRef, useState } from 'react';
import { MAX_RULES, MAX_SPOKEN, MAX_TERM, type Pronunciation } from '../narration';
import { Icon } from './Icon';

const empty: Pronunciation = { term: '', spoken: '', matchCase: false };
const inputClass = 'mt-1.5 block w-full rounded-xl bg-surface-container-lowest px-3 py-2.5 text-on-surface placeholder:text-on-surface-variant/70 focus:outline-secondary';

export function PronunciationEditor({
  rules, onSave, onPreview, previewing, error,
}: {
  rules: Pronunciation[];
  onSave: (rules: Pronunciation[]) => void;
  onPreview: (text: string) => void;
  previewing: 'idle' | 'loading' | 'playing';
  error: string | null;
}) {
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState(empty);
  const input = useRef<HTMLInputElement>(null);
  const term = draft.term.trim().normalize();
  const spoken = draft.spoken.trim();
  const duplicate = rules.some((rule, i) =>
    i !== editing && rule.term.toLowerCase() === term.toLowerCase());
  const full = editing === null && rules.length >= MAX_RULES;
  const valid = term && spoken && !duplicate && !full;
  const reset = () => {
    setDraft(empty);
    setEditing(null);
  };

  return (
    <section className="grid grid-cols-12 gap-6 items-start">
      <div className="col-span-12 md:col-span-4">
        <h3 className="font-headline font-semibold">Pronunciation dictionary</h3>
        <p className="text-sm text-on-surface-variant mt-2 font-label">
          Teach the narrator names, acronyms and phrases. Whole words change in speech and new exports. The original text stays intact.
        </p>
      </div>
      <div className="col-span-12 md:col-span-8 min-w-0 bg-surface-container-low rounded-2xl p-5 md:p-6 font-label text-sm">
        <form onSubmit={event => {
          event.preventDefault();
          if (!valid) return;
          const rule = { ...draft, term, spoken };
          onSave(editing === null ? [rule, ...rules] : rules.map((item, i) => i === editing ? rule : item));
          reset();
          input.current?.focus();
        }}>
          <div className="grid sm:grid-cols-2 gap-3">
            <label className="text-xs font-semibold">Written as
              <input ref={input} placeholder="e.g. SQL" value={draft.term} className={inputClass}
                maxLength={MAX_TERM} onChange={e => setDraft({ ...draft, term: e.target.value })} />
            </label>
            <label className="text-xs font-semibold">Say it like
              <input placeholder="e.g. sequel" value={draft.spoken} className={inputClass}
                maxLength={MAX_SPOKEN} onChange={e => setDraft({ ...draft, spoken: e.target.value })} />
            </label>
          </div>
          <div className="mt-3 flex items-center gap-2 flex-wrap text-xs">
            <label className="inline-flex items-center gap-2 mr-auto cursor-pointer">
              <input type="checkbox" className="accent-secondary" checked={draft.matchCase}
                onChange={e => setDraft({ ...draft, matchCase: e.target.checked })} />
              Match case
            </label>
            {editing !== null && <button type="button" onClick={reset}>Cancel</button>}
            <button type="button" disabled={!spoken && previewing === 'idle'} onClick={() => onPreview(spoken)}
              className="bg-surface-container-lowest rounded-full inline-flex items-center gap-1 font-semibold px-3 py-2 disabled:opacity-50">
              <Icon name={previewing === 'idle' ? 'volume_up' : 'stop'} className="text-[16px]" />
              {previewing === 'idle' ? 'Listen' : previewing === 'loading' ? 'Loading…' : 'Stop'}
            </button>
            <button type="submit" disabled={!valid}
              className="rounded-full px-4 py-2 bg-secondary text-on-secondary font-semibold disabled:opacity-50">
              {editing === null ? 'Add rule' : 'Save changes'}
            </button>
          </div>
          {(duplicate || full || error) && <p role="alert" className="mt-2 text-xs text-error">
            {duplicate ? 'This term already has a rule. Edit it below.' : full ? 'Dictionary full. Remove a rule to add another.' : error}
          </p>}
        </form>
        {rules.length > 0 && (
          <ul className="mt-4 max-h-64 overflow-y-auto divide-y divide-outline-variant/30 bg-surface-container-lowest rounded-xl px-3">
            {rules.map((rule, index) => (
              <li key={rule.term} className="py-2 flex items-center gap-2">
                <div className="min-w-0 flex-1 break-words">
                  <span className="font-semibold">{rule.term}</span>
                  <span className="text-on-surface-variant"> → {rule.spoken}</span>
                  {rule.matchCase && <div className="text-xs text-secondary">Case-sensitive</div>}
                </div>
                <button type="button" aria-label={`Edit ${rule.term}`} className="p-2" onClick={() => {
                  setDraft(rule);
                  setEditing(index);
                  input.current?.focus();
                }}><Icon name="edit" className="text-[18px]" /></button>
                <button type="button" aria-label={`Remove ${rule.term}`} className="p-2 text-on-surface-variant hover:text-error"
                  onClick={() => {
                    onSave(rules.filter((_, i) => i !== index));
                    if (editing === index) reset();
                    else if (editing !== null && editing > index) setEditing(editing - 1);
                  }}><Icon name="delete_outline" className="text-[18px]" /></button>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-xs text-on-surface-variant" role="status">
          {rules.length} {rules.length === 1 ? 'rule' : 'rules'} saved in this browser
        </p>
      </div>
    </section>
  );
}
