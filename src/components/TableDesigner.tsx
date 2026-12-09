import { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import type { DatabaseKind, SchemaTableInfo } from '../api/types';
import { formatQualifiedObject, quoteIdentifier } from '../utils/sqlFormatting';
import { FlatSelect } from './FlatSelect';

const fieldClass = 'min-w-0 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-zinc-100 outline-none focus:border-sky-500';

interface DraftColumn {
  id: number;
  name: string;
  type: string;
  nullable: boolean;
  defaultSql?: string;
  key: boolean;
}

interface TableDesignerProps {
  kind: DatabaseKind;
  schema: string;
  table?: SchemaTableInfo;
  close: () => void;
  openScript: (title: string, sql: string) => void;
}

type Change = 'add' | 'rename' | 'drop';

export function TableDesigner({ kind, schema: initialSchema, table, close, openScript }: TableDesignerProps) {
  const [schema, setSchema] = useState(initialSchema);
  const [name, setName] = useState('');
  const [columns, setColumns] = useState<DraftColumn[]>([{ id: 1, name: table ? '' : 'id', type: 'INTEGER', nullable: Boolean(table), key: !table }]);
  const [change, setChange] = useState<Change>('add');
  const [oldColumn, setOldColumn] = useState(table?.columns[0]?.name ?? '');
  const [error, setError] = useState('');
  const hasSchema = kind !== 'Sqlite' && kind !== 'Firebird';
  const q = (value: string) => quoteIdentifier(kind, value);

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [close]);

  const update = (id: number, patch: Partial<DraftColumn>) => {
    setColumns((current) => current.map((column) => column.id === id ? { ...column, ...patch } : column));
    setError('');
  };

  const review = (event: React.FormEvent) => {
    event.preventDefault();
    const tableName = table?.name ?? name.trim();
    const target = formatQualifiedObject(kind, schema.trim(), tableName);
    const definition = (c: DraftColumn) => `${q(c.name.trim())} ${c.type.trim()}${c.defaultSql?.trim() ? ` DEFAULT ${c.defaultSql.trim()}` : ''}${c.nullable && !c.key ? '' : ' NOT NULL'}`;
    if (!tableName || (hasSchema && !schema.trim())) {
      setError('Enter a table name and schema.');
      return;
    }

    let sql: string;
    if (table && change === 'drop') {
      sql = `ALTER TABLE ${target} DROP${kind === 'Firebird' ? '' : ' COLUMN'} ${q(oldColumn)};`;
    } else if (table && change === 'rename') {
      const newName = name.trim();
      if (!newName || table.columns.some((column) => column.name === newName)) {
        setError('Enter a new column name.');
        return;
      }
      if (kind === 'SqlServer') {
        if (newName.length > 128) {
          setError('SQL Server column names may contain at most 128 characters.');
          return;
        }
        const str = (value: string) => `N'${value.replaceAll("'", "''")}'`;
        sql = `EXEC sys.sp_rename @objname = ${str(`${target}.${q(oldColumn)}`)}, @newname = ${str(newName)}, @objtype = N'COLUMN';`;
      } else {
        sql = kind === 'Firebird'
          ? `ALTER TABLE ${target} ALTER ${q(oldColumn)} TO ${q(newName)};`
          : `ALTER TABLE ${target} RENAME COLUMN ${q(oldColumn)} TO ${q(newName)};`;
      }
    } else {
      const names = columns.map((column) => column.name.trim());
      if (names.some((value) => !value) || columns.some((column) => !column.type.trim())) {
        setError('Enter a name and SQL type for each column.');
        return;
      }
      if (new Set(names).size !== names.length || table?.columns.some((column) => names.includes(column.name))) {
        setError('Use a different name for each column.');
        return;
      }
      if (table) {
        sql = `ALTER TABLE ${target} ADD ${definition(columns[0])};`;
      } else {
        const definitions = columns.map(definition);
        const primaryKey = columns.filter((column) => column.key).map((column) => q(column.name.trim()));
        if (primaryKey.length) definitions.push(`PRIMARY KEY (${primaryKey.join(', ')})`);
        sql = `CREATE TABLE ${target} (\n  ${definitions.join(',\n  ')}\n);`;
      }
    }
    openScript(`${table ? 'Design' : 'Create'} ${tableName}`, sql);
    close();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs" onClick={close}>
      <form role="dialog" aria-modal="true" aria-labelledby="designer-title" onSubmit={review}
        onClick={(event) => event.stopPropagation()}
        className="max-h-[90vh] w-full max-w-2xl overflow-auto rounded-lg border border-zinc-700 bg-zinc-950 text-xs text-zinc-200 shadow-2xl">
        <header className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <h2 id="designer-title" className="text-sm font-semibold">{table ? `Design ${table.name}` : 'New Table'}</h2>
          <button type="button" aria-label="Close designer" className="rounded p-1 hover:bg-zinc-800" onClick={close}>
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="space-y-4 p-4">
          {table ? (
            <>
              <div className="max-h-48 overflow-auto rounded border border-zinc-800">
                <table className="w-full text-left">
                  <thead><tr className="bg-zinc-900"><th className="px-2 py-1.5">Column</th><th>Type</th><th>Nullable</th><th>Key</th></tr></thead>
                  <tbody>{table.columns.map((column) => (
                    <tr key={column.name} className="border-t border-zinc-800">
                      <td className="px-2 py-1.5 font-mono">{column.name}</td><td>{column.dataType}</td>
                      <td>{column.isNullable ? 'Yes' : 'No'}</td><td>{column.isPrimaryKey ? 'Primary' : ''}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <div className="flex flex-wrap items-start gap-2">
                <FlatSelect ariaLabel="Design change" value={change} className="w-40" onChange={(value) => { setChange(value as Change); setError(''); }}
                  options={[{ value: 'add', label: 'Add column' }, { value: 'rename', label: 'Rename column' }, { value: 'drop', label: 'Drop column' }]} />
                {change !== 'add' && <FlatSelect ariaLabel="Existing column" value={oldColumn} className="w-40" onChange={setOldColumn}
                  options={table.columns.map((column) => ({ value: column.name, label: column.name }))} />}
                {change === 'rename' && <input aria-label="New column name" placeholder="New column name" className={fieldClass}
                  value={name} onChange={(event) => setName(event.target.value)} />}
              </div>
            </>
          ) : (
            <div className="flex flex-wrap gap-3">
              {hasSchema && <label className="flex flex-col gap-1">Schema<input className={fieldClass} value={schema}
                onChange={(event) => setSchema(event.target.value)} required /></label>}
              <label className="flex flex-1 flex-col gap-1">Table name<input autoFocus className={fieldClass} value={name}
                onChange={(event) => setName(event.target.value)} required /></label>
            </div>
          )}
          {(!table || change === 'add') && (
            <div className="space-y-2">
              {columns.map((column, index) => (
                <div key={column.id} className="flex flex-wrap items-end gap-2">
                  <label className="flex min-w-24 flex-1 flex-col gap-1">Column name
                    <input className={fieldClass} aria-label={`Column ${index + 1} name`} value={column.name}
                      onChange={(event) => update(column.id, { name: event.target.value })} required />
                  </label>
                  <label className="flex min-w-24 flex-1 flex-col gap-1">SQL type
                    <input className={fieldClass} aria-label={`Column ${index + 1} SQL type`} value={column.type}
                      onChange={(event) => update(column.id, { type: event.target.value })} required />
                  </label>
                  <label className="flex min-w-24 flex-1 flex-col gap-1">Default SQL
                    <input className={fieldClass} aria-label={`Column ${index + 1} default SQL`} placeholder="Optional"
                      value={column.defaultSql ?? ''} onChange={(event) => update(column.id, { defaultSql: event.target.value })} />
                  </label>
                  <label className="flex items-center gap-1 px-1 py-1.5"><input type="checkbox" checked={column.nullable && !column.key}
                    disabled={column.key} onChange={(event) => update(column.id, { nullable: event.target.checked })} /> Nullable</label>
                  {!table && <label className="flex items-center gap-1 py-1.5"><input type="checkbox" checked={column.key}
                    onChange={(event) => update(column.id, { key: event.target.checked })} /> Primary key</label>}
                  {!table && <button type="button" aria-label={`Remove column ${index + 1}`} className="rounded p-1.5 hover:bg-zinc-800 disabled:opacity-40"
                    disabled={columns.length < 2} onClick={() => setColumns((current) => current.filter((c) => c.id !== column.id))}><X className="h-4 w-4" /></button>}
                </div>
              ))}
              {!table && <button type="button" className="flex items-center gap-1 rounded px-1 py-1 text-sky-400 hover:bg-zinc-800"
                onClick={() => setColumns((current) => [...current, { id: current.at(-1)!.id + 1, name: '', type: 'VARCHAR(255)', nullable: true, key: false }])}>
                <Plus className="h-3.5 w-3.5" /> Add Column
              </button>}
            </div>
          )}
          {error && <p role="alert" className="text-red-400">{error}</p>}
        </div>
        <footer className="flex items-center justify-end gap-2 border-t border-zinc-800 p-3">
          <button type="button" className="rounded px-3 py-1.5 hover:bg-zinc-800" onClick={close}>Cancel</button>
          <button className="rounded bg-sky-600 px-3 py-1.5 font-medium text-white hover:bg-sky-700" type="submit">Review SQL</button>
        </footer>
      </form>
    </div>
  );
}
