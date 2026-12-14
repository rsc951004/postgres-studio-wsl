# PostgreSQL Studio WSL

An independent project based on [PostgreSQL Studio by atherrehan](https://github.com/atherrehan/orca-postgres), version 0.1.3. It adds support for projects on Orca’s Ubuntu (WSL) host while retaining support for Windows projects.

![PostgreSQL Studio](assets/cover.png)

**A pgAdmin-style PostgreSQL client inside the [Orca IDE](https://orca.dev).** Browse your
databases, open a Query Tool on any table in one click, and run SQL next to the code that uses it.
Sign in with a username and password or with **Microsoft Entra ID** (Azure Database for PostgreSQL
and other Entra-protected servers).

> **Unofficial.** PostgreSQL Studio is a community plugin. It is not affiliated with or endorsed by
> the PostgreSQL Global Development Group, pgAdmin or Microsoft.

## Features

| | |
|---|---|
| **Object browser** | Servers → databases → schemas → tables, views, materialized views, foreign tables, functions and sequences → columns, indexes and constraints. Loaded as you expand; **Refresh** on any level shows objects created since. **View Data**, **Query Tool** and an exact **Count rows** (on request) on tables. |
| **Query Tool** | A `.pgsql` editor with PostgreSQL syntax highlighting and table/column autocomplete. Connection and database pickers in the toolbar. Run the selection, the whole script (F5 / Ctrl+Enter) or the statement at the cursor (Alt+F5). |
| **Results** | A fast grid for large results (rows are streamed and paged), several result sets per script, a Messages tab with notices, timings and row counts, and errors that point at the line and column. Copy cells, with or without headers. |
| **Transactions** | Auto-commit on or off, **Commit** / **Rollback** buttons, and the transaction state always visible. **Stop** cancels a running statement on the server. |
| **Safety** | Asks **"Are you sure?"** before `DELETE` or `UPDATE` without `WHERE`, `TRUNCATE` or `DROP`. Connections marked *production* ask before every risky statement, start with auto-commit off and use their own statement timeout. Connections marked *read-only* open read-only sessions. |
| **Sign-in** | Username and password (remembered in your OS keyring, or asked each time). Microsoft Entra ID through the **Azure CLI** (`az login`) or **browser sign-in** with MFA. |
| **Secure transport** | TLS with full certificate and host-name checks by default; your own CA certificate is supported. |

Unsaved connection forms are saved in the plugin’s local storage so they can be restored after a panel reload. The draft contains the non-password fields and is deleted on Save or Cancel; typed passwords are never stored in the draft and must be re-entered after a reload.

## Getting started

1. Install it from GitHub (in Windows PowerShell):

   ```powershell
   & "$env:LOCALAPPDATA\Programs\orca\resources\bin\orca.exe" plugin install rsc951004/postgres-studio-wsl@v0.3.0
   ```

   Orca lists the requested access; approve it to enable the plugin. Needs Orca 1.4.276 or later.
   Disable the original PostgreSQL Studio first: both register the Query Tool for `.pgsql` and `.sql`.
2. Open the **PostgreSQL** panel (database icon) → **Connections** → **Add connection**.
3. Fill in host, port, database and user, pick a sign-in method, then **Test** and **Save**.
4. Switch to **Browser**, expand your server, and press **View Data** on a table, or **Query Tool**
   anywhere. You can also create a file with **New file → PostgreSQL Query Editor**.

Query files start with two comment lines naming the connection and database:

```sql
-- connection: Local dev
-- database: shop

select * from orders limit 100;
```

Only **names** are stored in a query file, never a host, user or password, so query files are safe
to share. The pickers in the toolbar keep these lines up to date.

### Import connections

In **Connections**, choose **Import**. Select a JSON file or paste JSON, then choose **Review** before importing. **Use template** fills the editor with an example; [connections.example.json](examples/connections.example.json) is also available. The file format is versioned:

```json
{
  "version": 1,
  "connections": [{
    "name": "Example local", "host": "localhost", "port": 5432,
    "database": "example", "user": "example", "password": "replace-me",
    "tls": { "mode": "verify-full" }, "readOnly": false,
    "production": false, "color": "none"
  }]
}
```

`name`, `host`, `port`, `database` and `user` are required. `password` is optional (1–1024 characters, no NUL). `tls`, `readOnly`, `production` and `color` are optional and default to `verify-full`, `false`, `false` and `none`. TLS modes are `verify-full`, `verify-ca` and `disable`; `tls.caPem` may contain a PEM CA certificate with TLS enabled. Colors are `none`, `blue`, `green`, `orange`, `red` and `purple`. Imports create password-authentication profiles; Entra profiles should be created in the form. Up to 200 entries and 1 MiB are accepted. Existing names, matched case-insensitively, are skipped; invalid entries report an error without stopping the rest.

**The import file contains plaintext passwords.** Keep it private and delete it when finished. Passwords are passed only to the normal OS-keyring save path, never to profile storage; if the OS keyring is unavailable, the profile is imported without the password and the result says so. Names and other non-password fields are stored with the profile. Do not commit import files; use the ignored name `connections.local.json`.

### Query Tool execution recovery

Closing or recreating the editor frame does not stop a running query. When the document text, connection and database uniquely match a recent execution, the editor reattaches without executing SQL; otherwise use **Recent executions** and **Attach** to select one explicitly. The list may show the beginning of SQL in memory. Check the displayed connection and database before attaching.

The worker retains rows and messages in memory while it runs; results remain until a new run in the same session, you choose **Clear results & release**, or the worker stops; a worker restart discards result rows and database sessions. Finish any running query and commit or roll back before releasing a session. A compact log of the last 50 executions is stored without SQL, passwords or result rows; it keeps up to 200 command tags and counts per execution. A run interrupted by a worker restart is marked **outcome unknown**: check the database before deciding whether to retry. Scripts are limited to 500 statements per run. Existing 20-session and result memory limits still apply.

### Microsoft Entra ID

- **Azure CLI**: run `az login` once. PostgreSQL Studio asks the CLI for a short-lived database
  token each time it connects. Nothing to configure.
- **Browser sign-in (MFA)**: register an app in Microsoft Entra ID:
  1. **App registrations → New registration**, any name, *Accounts in this organizational directory*.
  2. **Authentication → Add a platform → Mobile and desktop applications**, redirect URI
     `http://localhost`.
  3. **API permissions → Add → APIs my organization uses → Azure OSSRDBMS Database →
     user_impersonation**.
  4. Put the **Application (client) ID**, and your tenant ID, in **Settings → PostgreSQL Studio**.

  Then press **Sign in** on the connection. Your browser opens Microsoft's sign-in page.

The database user must be the Entra user or group configured as an Entra admin or role on the server.

## Settings

| Setting | Default | |
|---|---|---|
| Row limit | 1000 | Rows fetched per query before you ask for more. |
| Statement timeout | 0 (none) | For normal connections, in seconds. |
| Production statement timeout | 60 | For connections marked *production*. |
| Confirm destructive statements | on | Ask before `DELETE`/`UPDATE` without `WHERE`, `TRUNCATE` and `DROP`. Production connections always ask. |
| Entra ID app (client) ID | — | Only for browser sign-in. |
| Entra ID tenant | `organizations` | A tenant ID (GUID) or `organizations`. |

## Security model

- **Secrets stay in the worker and your OS keyring.** Passwords and Microsoft tokens are only ever
  handled by the plugin's background worker. The panel and the editor never see them. A password is
  stored only if you ask, and only when Orca can use your OS keyring. The plugin refuses otherwise.
- **A saved password only goes where it was saved for.** If you change a connection's host, port or
  user, the saved password is not sent until you type it again.
- **Verified TLS by default.** `verify-full` checks the certificate and the host name. Modes that
  skip checks (`require`, `prefer`, `allow`) are not offered. Entra connections cannot turn TLS off.
- **No telemetry.** The plugin connects only to the PostgreSQL servers you configure and, for
  Entra ID, to Microsoft's sign-in service or your local Azure CLI.
- **Guards against accidents.** The worker enforces the confirmations and the read-only mode before
  it opens a connection, so the editor cannot skip them.

Read [SECURITY.md](SECURITY.md) for the full threat model, the limits of the guards, and how to check
these claims yourself.

### Permissions

| Orca asks for | Used for |
|---|---|
| Store secrets in the plugin's encrypted file | Remembered passwords and the Microsoft sign-in cache. |
| Store data in the plugin's storage | Your saved connections (no secrets). |
| Read and change the plugin's settings | The settings above. |
| Read your workspaces | Finding the focused workspace's folder for **View Data** / **Query Tool**. |
| Open files in Orca (and Orca's other workspace actions) | Opening the new query tab. The plugin uses no other workspace action. |

**View Data** and **Query Tool** create a query file in a hidden `.pgstudio/` folder of the
focused workspace. That folder has its own `.gitignore`, so the files are never committed. Delete
the folder whenever you like.

## Development

```bash
npm ci --ignore-scripts
npm run build          # bundles src/ into dist/ (committed: Orca runs dist/ as is)
npm run check          # audit, typecheck, dist check, notices, tests, orca plugin validate
npm run dev            # orca plugin dev watch .
```

Live tests run only when you create `test/live.local.json` (git-ignored) pointing at a **test**
database. Never point them at a database with data you care about.

## Changelog

### 0.1.3 (2026-12-08)

- Refresh, expanding a node and Disconnect also update the open-connection count in the footer
  right away.

### 0.1.2 (2026-12-08)

- The panel footer and status bar count the database connections that are **really open**, matching
  `pg_stat_activity` (hover the footer for browser vs Query Tool tabs). Before, idle connections
  that had already closed were still counted.
- A Query Tool tab left unused for 30 minutes gives its session back; its next run reconnects. A
  running query or an open transaction is never dropped.

### 0.1.1 (2026-12-08)

- **Refresh** on databases, schemas and folders, not only servers.
- **Count rows** on tables: an exact count on request (read-only, 30 s limit). The estimated row
  counts are gone from the tree: PostgreSQL leaves them empty or stale for small tables.

### 0.1.0 (2026-12-07)

- Connections with username/password (OS keyring or ask each time) and Microsoft Entra ID (Azure
  CLI or browser sign-in), verified TLS by default, production and read-only markers.
- Object browser: databases, schemas, tables, views, materialized views, foreign tables, functions,
  sequences, columns, indexes and constraints, with **View Data** and **Query Tool** buttons.
- Query Tool for `.pgsql` files: connection and database pickers, autocomplete, streamed results
  grid, messages, cancel, auto-commit and transactions.
- Confirmation before `DELETE`/`UPDATE` without `WHERE`, `TRUNCATE` and `DROP`; wider confirmations,
  timeouts and auto-commit off on production connections.

## License

[MIT](LICENSE). Bundled third-party packages and their licenses are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
