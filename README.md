# DB Explorer

DB Explorer is a desktop SQL client for Windows and macOS. Organize scripts and connections by project, explore tables, compare databases and review changes before writing them.

[Download a release](https://github.com/kriserickson/db-explorer/releases) · [Help](#help) · [Contributing](#contributing) · [MIT license](LICENSE)

<p align="center"><img src="docs/images/db-explorer-hero.jpg" alt="DB Explorer hero illustration showing connected databases, SQL and query results" width="85%"></p>

## Help

Open **Help → DB Explorer Help** or press **F1** to search the built-in guide. **Help → Check for Updates** opens a separate dialog with the installed version, release information and available installation options.

![DB Explorer's searchable in-app help guide](docs/screenshots/db-explorer-help.png)

### Try it with Sample Store

On first launch, DB Explorer creates **Sample Store (SQLite)**. You can try these steps without a database server or credentials.

![Sample Store workspace showing the SQL editor, query results and project sidebar](docs/screenshots/db-explorer-workspace.png)

1. Choose **Sample Store (SQLite)** in the project picker. Under **SQL Files**, open **Active Customers (Editable)** and choose **Run**.
2. Double-click a customer name, change it and press Enter. Choose **Preview SQL** to see which row would change. Close the preview and choose **Discard** to leave the database untouched.
3. Open **Revenue by Customer** and run it. Each row summarizes multiple orders, so the grid cannot map an edit to a single order.
4. On the **Active Customers (Editable)** file row, click the History icon that appears when you hover or focus the row, or use the editor toolbar's **History** button. Compare the saved versions to see when the active-customer filter was added.

To try a query of your own, open a scratch console, select **Sample Store (Local SQLite)** and run this report. Each row counts active customers in one tier.

```sql
SELECT tier, COUNT(*) AS active_customers
FROM customers
WHERE active = 1
GROUP BY tier
ORDER BY active_customers DESC;
```

### Connect your own database

Choose **File → Manage Projects** and create a project in a writable folder. Click **+** beside **Connections**, choose a provider and enter its connection details. Test and save the connection, then expand it in the sidebar.

![Connections sidebar with the Sample Store local SQLite connection and its tables](docs/screenshots/db-explorer-connections.png)

| Provider | What to check |
| --- | --- |
| SQL Server, LocalDB or Azure SQL | Server or instance, authentication method and database |
| PostgreSQL | Host, port, database and schema |
| MySQL or MariaDB | Host, port and database |
| Firebird 2.x–5.x | Database path or alias as seen by the Firebird server |
| SQLite | Full path to the local database file |

For an **SSH tunnel**, select a profile for the jump host and enter the database address as seen from that host. To reuse settings, right-click a connection and choose **Duplicate Connection**, then edit the copy and verify its destination.

![SSH tunnel profile form with safe example values](docs/screenshots/db-explorer-ssh-tunnel.png)

Choosing **Production** enables read-only mode by default. It accepts a single SELECT and blocks app write actions. Use a database account with only the permissions you need. Check the environment badge and database selector before running a script.

### Work with scripts and history

A project keeps connection definitions and tracked SQL files together. Give files descriptive names and tags, then find them with the sidebar filter or **Quick Open**. Use scratch consoles for temporary work.

| To do this | Use |
| --- | --- |
| Run one statement in a script | Clear gutter checks, place the cursor in the statement and choose **Run → Run Current Statement**. |
| Run several statements | Check the boxes beside the line numbers. **Run Selected** runs them in file order. Highlighting text alone does not select statements to execute. |
| Inspect a slow query | Choose **Explain** for a single SELECT, then open **Explain Plan**. |
| Recover a previous edit | Click the History icon on the tracked file row, or choose **History** in the editor toolbar. **Revert** changes the script and cannot undo database writes. |
| Find a previous execution | Open **Query History**. **This tab** filters the latest 100 project runs to the active file or console. **All tabs** includes other consoles and earlier sessions. Open SQL in a new tab to inspect it before rerunning. |
| Change shortcuts | Open **Settings → Keybindings**. The keyboard reference in Help shows your current bindings. |

### Review changes before committing

For a manual SQL change, first run a SELECT with the intended WHERE clause. Note the keys and expected count. On a connection that supports transactions, choose **Begin Tx**, execute the change and verify the affected rows in the same tab. Choose **Rollback** for a rehearsal or unexpected result. Choose **Commit** to keep the changes. Some databases commit schema changes implicitly.

For grid edits, start with a single table and include its primary key. Edit cells or inspect JSON in the viewer. Review the table, keys and values in **Preview SQL**. **Apply** writes staged edits in a transaction. **Discard** removes pending edits. Saving a SQL file saves the script only.

### Explore and compare data

Double-click a table or choose **Select All Rows** to open its console. The table menu also offers **Show DDL**, **Script Table As**, and table design. The designer opens its SQL in a console for review.

For pageable query results, **Filters** applies column conditions on the server before paging. **Search this page** searches the rows already loaded. A foreign-key link opens the referenced row in a separate console when the result includes all columns in the key.

Database and table context menus offer an **ER Diagram**. The database menu also offers **Sessions and Locks**, with manual or five-second refresh. Monitoring visibility follows the database account's permissions. SQLite shows DB Explorer's local sessions.

Right-click a database and choose **Compare Schemas** to compare visible tables and views with another database of the same provider. Review source and target DDL and open additive migration SQL in the target console. Changes to existing types and constraints and removal of target-only objects require manual review. The preview performs no database writes.

Use **Compare Data** to inspect differences between tables. Match rows by a stable key and check the direction of the proposed synchronization before running generated SQL.

### Import, export and generate rows

Right-click a table and choose **Import CSV**. Choose a UTF-8 comma-delimited file, map fields, and validate the preview. Import supports up to 5 MB and 10,000 data rows per file. Inserts run in a transaction, with database constraints checked when importing.

On a writable Development or Test connection, right-click a table and choose **Generate Test Data**. Preview up to 200 seeded rows and check the destination before inserting. The generator reuses existing parent keys where possible and leaves database-generated values to the database.

Use **Export** in the grid to copy results as CSV, JSON or SQL, or download CSV or JSON. Check the exported row count, especially for paged results.

### Back up and restore a database

Use the database context menu to choose a transfer. For SQLite and Firebird, right-click the connection row.

| Provider | Format | Requirements |
| --- | --- | --- |
| SQLite | SQLite database file | Import replaces the selected database contents. |
| PostgreSQL | Custom-format archive | `pg_dump` and `pg_restore` on PATH. Import into an existing database as the connected role. Source ownership and grants are omitted. |
| MySQL / MariaDB | SQL dump | The corresponding MySQL or MariaDB command-line tools on PATH. Import runs against the selected database. |
| Firebird | `.fbk` | `gbak` on PATH. Restore to a new database path or alias on the Firebird server. |
| SQL Server | `.bak` | A path accessible to the SQL Server service. Restore creates a new database. |
| Azure SQL Database | `.bacpac` | Import creates a new database on the Azure SQL server. |

On macOS, DB Explorer also checks standard Homebrew and Firebird installation paths for command-line tools.

### Control AI context

Open the AI assistant from **View** and configure it in **Settings → AI Assistant**. Hosted providers require your own API key (BYOK); DB Explorer supports the OpenAI API, OpenRouter, Anthropic, and Google Gemini. Consumer subscriptions such as ChatGPT Plus are not supported. Local or self-hosted OpenAI-compatible endpoints such as Ollama and LM Studio can be used without a hosted API key. Choose the least data needed for your question. The active SQL editor contents are sent in every exposure tier, including Schema Only. Remove secrets and sensitive SQL literals before asking a question.

![Example AI assistant session using only the Sample Store schema and local fallback](docs/screenshots/db-explorer-ai-example.png)

| Exposure tier | What it permits |
| --- | --- |
| Schema Only | Database structure without row samples |
| Schema + SQL Errors / Plans | Additional diagnostic context for debugging |
| Read-Only Sampling | Approve a read-only query for up to five rows, review the result, then decide whether to send it to the assistant |

Keep secrets out of prompts. Inspect suggested SQL and confirm the target connection before running it.

### Troubleshooting

- **Missing table** — Check the selected database and schema, then choose **Refresh Schema**. Visibility depends on the database account.
- **Azure SQL firewall** — An Azure SQL IP rejection can offer to add a server-level rule for that one IP. This uses the signed-in Azure CLI and checks the account's firewall write permission on the matching server.
- **Desktop errors** — Choose **Help → Open Log Folder**. Note the time, version, provider and steps that triggered the error. Remove sensitive details before sharing logs.

## Contributing

See the [contributing guide](CONTRIBUTING.md) for browser and desktop setup, tests, diagnostics and release instructions. DB Explorer is available under the [MIT license](LICENSE).
