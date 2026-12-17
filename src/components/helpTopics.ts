export const topics = [
  {
    title: 'Run your first query',
    summary: 'Check the target, run a small read, then save the SQL you want to keep.',
    sections: [
      ['Try the sample database', 'Choose Sample Store (SQLite) in the project picker. Under SQL Files, open Active Customers (Editable) and choose Run. Double-click a name, change it, then choose Preview SQL. Close the preview and choose Discard to leave the sample unchanged.'],
      ['Create a workspace', 'For your own database, choose File → Manage Projects and create a project in a folder you can write to. Each project has its own connections and tracked SQL files.'],
      ['Connect', 'Click + beside Connections. Choose the database provider, enter the connection details and test them before saving. Expand the saved connection to browse its databases and tables.'],
      ['Try a small read', 'Open a new scratch console. Check the connection and database in the editor toolbar, replace the editor text with just the line for your provider and choose Run. Expect one row with the value 1.', '-- SQLite, PostgreSQL, MySQL or SQL Server\nSELECT 1 AS probe;\n\n-- Firebird\nSELECT 1 AS probe FROM RDB$DATABASE;'],
      ['Explore real data', 'Double-click a table to open its rows. Compare the column names with the SQL in the editor. To keep an experiment, save it as a project SQL file with a name that describes the question it answers.'],
    ],
  },
  {
    title: 'Connections & SSH',
    summary: 'Choose the right host, file or tunnel for the database you want to reach.',
    sections: [
      ['Server connections', 'For PostgreSQL, MySQL, MariaDB and SQL Server, check the server, port or instance, authentication and initial database. If the server connects but the expected tables are missing, verify the database and schema before changing credentials.'],
      ['SQLite and Firebird', 'For SQLite, choose the local database file. An unexpected empty schema can mean you opened a different file. For remote Firebird, enter the database path or alias as the Firebird server sees it. A path on your laptop may mean something else on that server.'],
      ['Connect through SSH', 'Create an SSH profile for the jump host and select it in the connection. Enter the database host as seen from the jump host. If both services run on that machine, the database host may be localhost. Check SSH authentication first, then the database login.'],
      ['Protect production', 'Choosing Production turns on read-only mode by default. It allows a single SELECT and blocks write actions. Pair it with a database account that has only the permissions you need. Check the environment badge each time you switch tabs.'],
    ],
  },
  {
    title: 'Files & query history',
    summary: 'Recover an earlier edit or find the exact SQL that ran.',
    sections: [
      ['Find a file', 'Use the SQL Files filter for names or tags. Quick Open also finds files, connections and commands. Use a scratch console for a one-off check and a tracked file for scripts you expect to revisit.'],
      ['Recover a saved version', 'On the SQL Files row, click the History icon that appears when you hover or focus the row, or choose History in the editor toolbar. Select a revision and compare it with the current text side by side. Save a copy of any edits you want to keep before choosing Revert. Reverting changes the script. It cannot undo a query that already ran.'],
      ['Find an execution', 'Open Query History below the editor. This tab narrows the last 100 project runs to the current file or console. Choose All tabs to find work from another console or an older session. Filter by SQL, connection, database or error text.'],
      ['Review before replaying', 'Use the open icon to inspect the SQL in a new tab. The play icon can execute it immediately against the recorded target. For a write, open it first and recheck its WHERE clause and destination.'],
    ],
  },
  {
    title: 'Run part of a script',
    summary: 'Control exactly which statements run, even in a long file.',
    sections: [
      ['Run a single statement', 'With one statement in the editor, Run executes it immediately. In a longer script, clear any gutter checks, put the cursor inside the statement and choose Run Current Statement when prompted. On a blank line you may only see Run All Statements. Cancel and move the cursor into the SQL.'],
      ['Pick several statements', 'Check the boxes beside the line numbers. Run Selected shows the count and executes those statements in file order, even if you checked them in reverse. Checked statements take priority over the cursor. Highlighting text alone does not choose what runs.'],
      ['Try it on a test connection', 'Check the first and third statements. Run Selected (2) should skip the middle one. Clear the checks before running by cursor again.', "SELECT 'first' AS step;\nSELECT 'middle' AS step;\nSELECT 'last' AS step;"],
      ['Inspect a slow read', 'Isolate the SELECT in a scratch console and choose Explain. In Explain Plan, look for scans of large tables and joins that multiply rows. Compare plans using the same parameters and check that the revised query still returns the same rows.'],
    ],
  },
  {
    title: 'Transactions',
    summary: 'Preview a change and decide whether to keep it in the same editor session.',
    sections: [
      ['Before you write', 'Use a test database first. Run a SELECT with the exact WHERE clause you intend to use. Note the keys, current values and expected row count. Make sure your provider and table support transactions. Some schema changes can commit implicitly.'],
      ['Begin and verify', 'Choose Begin Tx. Run only the intended change, then read the same keys again in this tab. Another tab can use a different session and may still see the old values. Check both the affected row count and the new values.'],
      ['Finish promptly', 'Choose Rollback for a rehearsal, an error or an unexpected count. Choose Commit only when every change in the transaction is correct. An open transaction can hold locks. Canceling a running statement does not guarantee rollback.'],
      ['If the connection drops', 'Reconnect and read the affected records before retrying. If a commit succeeded just before the disconnect, repeating a write could apply it twice.'],
    ],
  },
  {
    title: 'Results, filters & export',
    summary: 'Find rows across pages and choose what to share.',
    sections: [
      ['Choose the result set', 'Each returned set has a Result tab. Select the one you need, then check the row count and paging controls. A page of rows can be a small part of the full result.'],
      ['Search loaded rows', 'Use the grid search box for a quick text match on rows already loaded. Clear it before paging. If you cannot find a known record, check the active result set and any column filters.'],
      ['Filter at the database', 'When Filters is available, choose a column, operator and value, then apply the filter. The database runs a new request. For complex queries without this control, add a WHERE clause in the editor and run the query again.'],
      ['Export carefully', 'Use Export to copy CSV, JSON or SQL, or download CSV or JSON. Check the columns and exported row count before sharing. A grid export is a snapshot of results. Use the database export tools for a restorable backup.'],
    ],
  },
  {
    title: 'Edit rows & JSON',
    summary: 'Stage changes in the grid, review the generated SQL and apply it.',
    sections: [
      ['Start with an editable result', 'Double-click a table or run a simple SELECT from one table including its primary key. Joins, aggregates, missing keys and read-only connections can prevent editing. Check the grid’s explanation if editing is unavailable.'],
      ['Stage a change', 'Double-click an editable cell and enter the new value. For JSON, open the JSON viewer and use its editor when available. Keep numbers and booleans unquoted if they should remain numbers and booleans. A JSON null inside a document differs from SQL NULL for the entire column.'],
      ['Review the write', 'Choose Preview SQL. Check the target table, changed columns and key values in every WHERE clause. If the wrong rows are staged, choose Discard. Saving the SQL file does not apply grid edits.'],
      ['Apply and refresh', 'Apply sends the pending edits to the database. If the grid reports stale results, rerun just the read query to verify the changes. Replaying a whole script may repeat writes.'],
    ],
  },
  {
    title: 'Schema & data comparison',
    summary: 'Understand a table before changing it or comparing two environments.',
    sections: [
      ['Inspect relationships', 'Right-click a table and choose Show DDL to see its definition. Open ER Diagram to trace foreign keys. For a join, match the referencing column to the related key and check whether several rows can match one parent.'],
      ['Compare structure', 'Right-click a database and choose Compare Schemas. Choose databases from the same provider. Review the source and target before opening any migration SQL in the target console. Look for missing objects and changed column types first. A type difference can explain unexpected data comparisons.'],
      ['Compare values', 'Choose Compare Data on a table. Match corresponding tables and use a stable key that identifies the same record on both sides. Inspect a few differences by key before deciding which side is correct.'],
      ['Prepare a schema change', 'Use Design or Script Table As to prepare SQL for review. Read the generated script in the console before running it. DROP and CREATE can destroy existing rows. Back up data and check dependent objects first.'],
    ],
  },
  {
    title: 'Import CSV',
    summary: 'Load a file into an existing table without confusing empty strings and missing values.',
    sections: [
      ['Preview the file', 'Right-click the destination table and choose Import CSV. Confirm the destination above the file picker. Choose a UTF-8 comma-delimited file with at most 10,000 data rows and a maximum size of 5 MB and set First row contains headers to match it. Choose Preview CSV.'],
      ['Check the mapping', 'Match the incoming fields to destination columns. Check dates, leading zeros and required fields. Decide whether empty fields should become NULL. An empty string may be meaningful in a text column.'],
      ['Validate and import', 'After changing a mapping, choose Validate Mapping. Resolve validation errors and check the row count on the Import button. Import once, then query the destination by a known key to verify a few records.'],
    ],
  },
  {
    title: 'Backups & restores',
    summary: 'Choose the transfer format for your provider and check where the file lives.',
    sections: [
      ['Find the transfer actions', 'Right-click the database, or the connection for SQLite and Firebird. Choose the provider’s Export or Import action. Test a restore on a separate destination before relying on a backup.'],
      ['SQLite', 'Import replaces the selected database contents. Back up the destination first and confirm the full paths of both files.'],
      ['PostgreSQL and MySQL', 'PostgreSQL uses pg_dump and pg_restore with a custom archive. Import into an existing database as the connected role. MySQL and MariaDB use SQL dumps and their command-line tools. Check that the desktop app can find the tools on PATH.'],
      ['Firebird', 'Use gbak for .fbk files. Restore to a new database path or alias on the Firebird server. Verify the server can write to that location.'],
      ['SQL Server and Azure SQL', 'SQL Server uses a .bak path accessible to its service account. A local folder on your desktop may be invisible to the server. Azure SQL Database uses .bacpac files. Both restore to a new database.'],
    ],
  },
  {
    title: 'AI assistant & privacy',
    summary: 'Control the context sent to your configured AI endpoint.',
    sections: [
      ['Start with schema', 'Open the AI panel from View. Check the endpoint in Settings and the active connection. Choose Schema Only to send database structure without row samples. Your active SQL editor contents are included in every exposure tier, so remove secrets and sensitive SQL literals before asking a question. Table and column names may also be sensitive.'],
      ['Explain an error', 'Schema + SQL Errors / Plans allows diagnostic context. Check SQL literals and error messages before sharing. Ask for a proposed fix and compare it with the original SQL before running anything.'],
      ['Review sample requests', 'Read-Only Sampling requires approval. Inspect the requested SQL and columns before allowing a local sample of up to five rows. Review the result separately before sending it to the AI. Decline if the sample could expose confidential fields.'],
    ],
  },
  {
    title: 'Troubleshooting',
    summary: 'Narrow down connection, performance and workspace problems.',
    sections: [
      ['Connection refused or timed out', 'Test the saved connection. Check host and port, VPN access and any SSH tunnel. For an Azure SQL firewall rejection, verify the server and client IP before accepting a firewall rule. The Azure CLI account needs permission to change that server.'],
      ['A table is missing', 'Confirm the project, connection and database. Right-click the database and choose Refresh Schema. If the object is still absent, check its schema and whether your login can see it.'],
      ['A query appears stuck', 'Check other tabs for an unfinished transaction. Where available, open Sessions and Locks from the database menu to look for blocking sessions. Identify the owner before intervening. After canceling, check transaction state before retrying.'],
      ['A panel disappeared', 'Use View to show the sidebar, results or AI panel. Reset Layout restores the workspace arrangement. Check Settings → Keybindings if a familiar shortcut stopped working.'],
      ['Collect diagnostic logs', 'In the desktop app, choose Help → Open Log Folder. Record the time, app version, provider and steps that triggered the problem. Redact credentials, host names, SQL literals and customer data before sharing logs.'],
    ],
  },
] as const;
