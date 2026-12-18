import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { useDialogStore } from '../store/useDialogStore';

export function AppDialogHost() {
  const { active, close } = useDialogStore();
  const [values, setValues] = useState<Record<string, string>>({});

  useEffect(() => {
    if (active?.kind === 'prompt') {
      const init: Record<string, string> = {};
      for (const f of active.options.fields) {
        init[f.key] = f.defaultValue ?? '';
      }
      setValues(init);
    }
  }, [active]);

  if (!active) return null;

  const handleCancel = () => {
    const current = active;
    close();
    if (current.kind === 'confirm') current.resolve(false);
    else current.resolve(null);
  };

  const handleConfirm = () => {
    const current = active;
    if (current.kind === 'prompt') {
      for (const f of current.options.fields) {
        if (f.required && !(values[f.key] ?? '').trim()) return;
      }
      close();
      current.resolve({ ...values });
    } else if (current.kind === 'confirm') {
      close();
      current.resolve(true);
    }
  };

  const handleChoice = (value: string) => {
    if (active.kind !== 'choice') return;
    const current = active;
    close();
    current.resolve(value);
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      onClick={handleCancel}
    >
      <div
        className="w-full max-w-md rounded-lg border border-zinc-700 bg-zinc-950 text-xs shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            handleCancel();
          }
          else if (e.key === 'Enter' && active.kind === 'confirm') handleConfirm();
        }}
      >
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <span className="text-sm font-medium text-zinc-100">{active.options.title}</span>
          <button onClick={handleCancel} className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100">
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleConfirm();
          }}
        >
          <div className="space-y-3 p-4">
            {active.options.message && (
              <p className="whitespace-pre-wrap leading-relaxed text-zinc-300">{active.options.message}</p>
            )}

            {active.kind === 'prompt' &&
              active.options.fields.map((field, idx) => (
                <div key={field.key}>
                  <label className="mb-1 block text-zinc-400">
                    {field.label}
                    {field.required && <span className="ml-0.5 text-red-400">*</span>}
                  </label>
                  <input
                    autoFocus={idx === active.options.fields.findIndex((f) => !f.readOnly)}
                    aria-label={field.label}
                    readOnly={field.readOnly}
                    className={`w-full rounded border border-zinc-700 px-2.5 py-1.5 outline-none focus:border-sky-500 ${
                      field.readOnly ? 'bg-zinc-900/50 text-zinc-400 select-text' : 'bg-zinc-900 text-zinc-100'
                    } ${field.monospace ? 'font-mono text-[11px]' : ''}`}
                    placeholder={field.placeholder}
                    value={values[field.key] ?? ''}
                    onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                  />
                </div>
              ))}
          </div>

          <div className="flex justify-end gap-2 border-t border-zinc-800 px-4 py-3">
            {active.kind === 'choice' ? (
              <>
                <button
                  type="button"
                  autoFocus={!active.options.choices.some((choice) => choice.variant === 'primary')}
                  onClick={handleCancel}
                  className="rounded border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800"
                >
                  Cancel
                </button>
                {active.options.choices.map((c) => {
                  const styleClass =
                    c.variant === 'primary'
                      ? 'bg-sky-600 font-medium text-white hover:bg-sky-500'
                      : c.variant === 'destructive'
                        ? 'bg-red-600 font-medium text-white hover:bg-red-500'
                        : c.variant === 'secondary'
                          ? 'border border-zinc-700 bg-zinc-800 text-zinc-200 hover:bg-zinc-700'
                          : 'border border-zinc-700 text-zinc-300 hover:bg-zinc-800';
                  return (
                    <button
                      key={c.value}
                      type="button"
                      autoFocus={c.variant === 'primary'}
                      onClick={() => handleChoice(c.value)}
                      className={`rounded px-3 py-1.5 ${styleClass}`}
                    >
                      {c.label}
                    </button>
                  );
                })}
              </>
            ) : (
              <>
                {active.options.cancelLabel !== null && (
                  <button
                    type="button"
                    onClick={handleCancel}
                    className="rounded border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800"
                  >
                    {active.options.cancelLabel ?? 'Cancel'}
                  </button>
                )}
                <button
                  type="submit"
                  autoFocus={active.kind === 'confirm'}
                  className={`rounded px-3.5 py-1.5 font-medium text-white ${
                    active.kind === 'confirm' && active.options.destructive
                      ? 'bg-red-600 hover:bg-red-500'
                      : 'bg-sky-600 hover:bg-sky-500'
                  }`}
                >
                  {active.options.confirmLabel ?? (active.kind === 'confirm' ? 'Confirm' : 'Save')}
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
