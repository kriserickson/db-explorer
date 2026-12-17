import { useState } from 'react';
import { Keyboard, Search } from 'lucide-react';
import { KEYBINDING_DEFINITIONS, formatKeybinding } from '../utils/keybindings';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { topics } from './helpTopics';

export function HelpGuide() {
  const bindings = useWorkspaceStore((state) => state.keybindings);
  const [search, setSearch] = useState('');
  const [selection, setSelection] = useState(0);
  const shortcuts = KEYBINDING_DEFINITIONS.map(({ id, label, category }) => ({
    label, category, keys: formatKeybinding(bindings[id]) || 'Unassigned',
  }));
  const titles = [...topics.map((topic) => topic.title), 'Keyboard shortcuts'];
  const terms = search.toLowerCase().trim().split(/\s+/);
  const matches = titles.map((_, i) => i).filter((i) => {
    const topic = topics[i];
    const text = topic
      ? [topic.title, topic.summary, ...topic.sections.flat()].join(' ')
      : [titles[i], ...shortcuts.map(({ label, keys }) => label + ' ' + keys)].join(' ');
    return terms.every((term) => text.toLowerCase().includes(term));
  });
  const current = matches.includes(selection) ? selection : matches[0];
  const topic = topics[current];
  const next = matches[matches.indexOf(current) + 1];

  return (
    <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
      <nav aria-label="Help topics" className="flex max-h-[32%] shrink-0 flex-col border-zinc-800 bg-zinc-900/60 sm:max-h-none sm:w-60 sm:border-r">
        <label className="m-3 flex items-center gap-2 rounded border border-zinc-700 bg-zinc-950 px-2 py-2 focus-within:border-sky-500">
          <Search className="h-4 w-4 text-zinc-400" />
          <input autoFocus type="search" aria-label="Search help" placeholder="Search help…" value={search}
            onChange={(e) => { setSearch(e.target.value); setSelection(-1); }}
            className="min-w-0 flex-1 bg-transparent text-xs text-zinc-100 outline-none" />
        </label>
        <div className="overflow-y-auto px-2 pb-3">
          {matches.map((i) => (
            <button key={i} aria-current={i === current ? 'page' : undefined} onClick={() => setSelection(i)}
              className="flex w-full items-center gap-2 rounded px-2 py-2 text-left text-xs text-zinc-300 hover:bg-zinc-800 aria-[current=page]:bg-sky-500/15 aria-[current=page]:text-sky-400">
              {i === topics.length ? <Keyboard className="h-4 w-4" /> : <span className="font-mono text-[11px] opacity-70">{String(i + 1).padStart(2, '0')}</span>}
              {titles[i]}
            </button>
          ))}
        </div>
      </nav>
      <div className="sr-only" role="status" aria-live="polite">
        {search && (matches.length === 0 ? 'No matching help topics.' : `${matches.length} help topics found.`)}
      </div>
      <article key={current} tabIndex={0} className="min-w-0 flex-1 overflow-y-auto p-5 text-[13px] leading-relaxed text-zinc-300 sm:p-7">
        {current === undefined ? (
          <>
            <h2 className="text-lg font-semibold text-zinc-100">No matching topics</h2>
            <button className="mt-3 text-sky-400 hover:underline" onClick={() => setSearch('')}>Show all topics</button>
          </>
        ) : (
          <>
            <h2 className="text-xl font-semibold tracking-tight text-zinc-100">{titles[current]}</h2>
            <p className="mt-1 border-b border-zinc-800 pb-4 text-zinc-400">{topic?.summary ?? 'Your current shortcuts. Change them in Settings → Keybindings.'}</p>
            {topic ? topic.sections.map(([heading, body, sql]) => (
              <section key={heading} className="mt-5">
                <h3 className="mb-1 font-semibold text-sky-400">{heading}</h3>
                <p>{body}</p>
                {sql && <pre className="mt-3 overflow-auto rounded-md border border-zinc-800 bg-zinc-900 p-3 text-xs leading-5 text-zinc-200"><code>{sql}</code></pre>}
              </section>
            )) : shortcuts.map(({ label, category, keys }) => (
              <div key={label} className="flex items-center justify-between gap-3 border-b border-zinc-800 py-2">
                <span><span className="text-zinc-500">{category} / </span>{label}</span>
                <kbd className="rounded border border-zinc-700 bg-zinc-900 px-2 text-xs">{keys}</kbd>
              </div>
            ))}
            {next !== undefined && <button className="mt-6 text-sky-400 hover:underline" onClick={() => setSelection(next)}>Next · {titles[next]} →</button>}
          </>
        )}
      </article>
    </div>
  );
}
