import { useState } from 'react';
import { api } from '../api/client';
import type { CsvImportPreview, CsvImportRequest, CsvMapping } from '../api/types';
import { retryWithAzureFirewall } from '../utils/azureFirewall';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { ConnectionMarkers } from './ConnectionMarkers';
import { DatabaseActionDialog, actionButton, secondaryButton } from './DatabaseActionDialog';
import type { DatabaseTreeTarget } from './DatabaseTreeMenu';
import { FlatSelect } from './FlatSelect';

export function CsvImportDialog({ target, close }: { target: DatabaseTreeTarget; close: () => void }) {
  const table = target.object!;
  const [content, setContent] = useState('');
  const [hasHeaders, setHasHeaders] = useState(true);
  const [emptyAsNull, setEmptyAsNull] = useState(false);
  const [preview, setPreview] = useState<CsvImportPreview | null>(null);
  const [mapping, setMapping] = useState<CsvMapping[] | null>(null);
  const [validated, setValidated] = useState(false);
  const [working, setWorking] = useState<'file' | 'preview' | 'import' | null>(null);
  const [error, setError] = useState('');
  const [imported, setImported] = useState<number | null>(null);

  const request = (): CsvImportRequest => ({
    database: target.database, schema: table.schema, table: table.name, content, hasHeaders, emptyAsNull, mapping,
  });

  const readFile = async (file: File | undefined) => {
    setContent('');
    setMapping(null);
    setPreview(null);
    setValidated(false);
    setError('');
    if (!file) return;
    setWorking('file');
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error('Choose a UTF-8 CSV file up to 5 MB.');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (!text.trim()) throw new Error('The CSV file is empty.');
      setContent(text);
    } catch (failure) {
      setError(failure instanceof TypeError ? 'The file must use UTF-8 encoding.' : failure instanceof Error ? failure.message : String(failure));
    } finally {
      setWorking(null);
    }
  };

  const validate = async () => {
    setWorking('preview');
    setError('');
    setValidated(false);
    try {
      const data = await retryWithAzureFirewall(() => api.previewCsv(target.projectId, target.connection.id, request()));
      setPreview(data);
      setMapping(data.mapping);
      setValidated(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setWorking(null);
    }
  };

  const importRows = async () => {
    if (!validated || !preview?.canImport || working) return;
    setWorking('import');
    setError('');
    try {
      const result = await retryWithAzureFirewall(() => api.importCsv(target.projectId, target.connection.id, request()));
      setImported(result.importedRows);
      const state = useWorkspaceStore.getState();
      state.markDatabaseResultsStale(target.projectId, target.connection, target.database);
      state.setStatusMessage(`Imported ${result.importedRows} ${result.importedRows === 1 ? 'row' : 'rows'} into ${table.name}`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setWorking(null);
    }
  };

  const busy = working !== null;
  return (
    <DatabaseActionDialog id="csv-import-title" title="Import CSV" close={close} busy={busy} actions={
      <>
        <button type="button" className={secondaryButton} disabled={busy} onClick={close}>Close</button>
        {imported === null && <>
          <button type="button" className={secondaryButton} disabled={!content || busy} onClick={() => void validate()}>
            {working === 'preview' ? 'Validating…' : preview ? 'Validate Mapping' : 'Preview CSV'}
          </button>
          {preview && <button type="button" className={actionButton} onClick={() => void importRows()}
            disabled={busy || !validated || !preview.canImport}>
            {working === 'import' ? 'Importing…' : `Import ${preview.rowCount} ${preview.rowCount === 1 ? 'row' : 'rows'}`}
          </button>}
        </>}
      </>
    }>
      <div className="flex flex-wrap items-center gap-2 text-zinc-300">
        <span>Destination</span>
        <strong className="text-zinc-100">{target.connection.name}{target.database ? ` / ${target.database}` : ''} / {table.name}</strong>
        <ConnectionMarkers connection={target.connection} />
      </div>
      {imported !== null ? <p role="status" className="text-emerald-400">Imported {imported} {imported === 1 ? 'row' : 'rows'} into {table.name}.</p> : (
        <>
          <div className="flex flex-wrap items-center gap-3 rounded border border-zinc-800 bg-zinc-900/60 p-3">
            <label className="grid flex-1 gap-1 text-zinc-300">CSV file
              <input type="file" accept=".csv,text/csv,text/plain" disabled={busy}
                onClick={(event) => { event.currentTarget.value = ''; }}
                onChange={(event) => void readFile(event.target.files?.[0])}
                className="min-w-0 file:mr-2 file:rounded file:border-0 file:bg-zinc-800 file:px-2 file:py-1 file:text-zinc-100" />
            </label>
            <label className="flex items-center gap-1.5"><input type="checkbox" checked={hasHeaders} disabled={busy}
              onChange={(event) => {
                setHasHeaders(event.target.checked); setPreview(null); setMapping(null); setValidated(false);
              }} /> First row contains headers</label>
            <label className="flex items-center gap-1.5"><input type="checkbox" checked={emptyAsNull} disabled={busy}
              onChange={(event) => { setEmptyAsNull(event.target.checked); setValidated(false); }} /> Treat empty fields as NULL</label>
          </div>
          {preview && (
            <>
              <div className="max-h-56 overflow-auto rounded border border-zinc-800">
                <table className="w-full text-left">
                  <thead className="sticky top-0 bg-zinc-900"><tr><th className="p-2">CSV field</th><th className="p-2">Destination column</th></tr></thead>
                  <tbody>
                    {preview.headers.map((header, sourceIndex) => (
                      <tr key={sourceIndex} className="border-t border-zinc-800">
                        <td className="break-all p-2">{header || `Column ${sourceIndex + 1}`}</td>
                        <td className="p-2">
                          <FlatSelect ariaLabel={`Map CSV field ${sourceIndex + 1}: ${header}`} disabled={busy}
                            value={mapping?.find((entry) => entry.sourceIndex === sourceIndex)?.targetColumn ?? ''}
                            onChange={(name) => {
                              setMapping((current) => [
                                ...(current ?? []).filter((entry) => entry.sourceIndex !== sourceIndex),
                                ...(name ? [{ sourceIndex, targetColumn: name }] : []),
                              ]);
                              setValidated(false);
                            }}
                            options={[{ value: '', label: 'Skip field' }, ...preview.columns.map((column) => ({
                              value: column.name, label: `${column.name} (${column.dataType})${column.required ? ' · required' : ''}`,
                              disabled: mapping?.some((entry) => entry.targetColumn === column.name && entry.sourceIndex !== sourceIndex),
                            }))]} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="max-h-32 overflow-auto rounded border border-zinc-800">
                <table aria-label="CSV sample" className="min-w-full whitespace-nowrap">
                  <thead className="bg-zinc-900"><tr><th className="px-2 py-1">Line</th>{preview.headers.map((header, index) =>
                    <th key={index} className="max-w-48 truncate px-2 py-1 text-left">{header || `Column ${index + 1}`}</th>)}</tr></thead>
                  <tbody>{preview.sample.map((row) => <tr key={row.line} className="border-t border-zinc-800">
                    <td className="px-2 py-1 text-zinc-400">{row.line}</td>{row.values.slice(0, preview.headers.length).map((value, index) =>
                      <td key={index} className="max-w-48 truncate px-2 py-1" title={value}>{value}</td>)}
                  </tr>)}</tbody>
                </table>
              </div>
              <p role="status" className="text-zinc-300">{validated
                ? `${preview.rowCount} data rows · ${preview.invalidRows} invalid rows. Database constraints are checked when importing.`
                : 'Validate the updated mapping before importing.'}</p>
              {validated && preview.issues.length > 0 && (
                <ul aria-label="Validation issues" className="max-h-24 list-inside list-disc overflow-auto rounded bg-red-500/10 p-2 text-red-400">
                  {preview.issues.map((issue, index) =>
                    <li key={index}>{issue.line != null ? `Line ${issue.line} · ` : ''}{issue.column ? `${issue.column} · ` : ''}{issue.message}</li>)}
                </ul>
              )}
            </>
          )}
        </>
      )}
      {error && <p role="alert" className="text-red-400">{error}</p>}
    </DatabaseActionDialog>
  );
}
