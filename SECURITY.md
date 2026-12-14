# Security

PostgreSQL Studio holds the keys to your databases: passwords, Microsoft Entra ID tokens and
sessions that can read and change data. This document says what the plugin promises, how each
promise is enforced, where the limits are, and how you can check it yourself.

## Reporting a vulnerability

Please report security problems privately through GitHub: on this repository, open
**Security → Report a vulnerability**. Do not open a public issue. You should get a reply within a
week. Fixes are released as a new version, and the advisory is published once users can update.

Only the latest release is supported.

## Threat model

| Threat | What could go wrong | Mitigation | Enforced by |
|---|---|---|---|
| Password theft at rest | A saved password is read from disk | Stored only in Orca's encrypted secrets, protected by the OS keyring, and only when you tick *Remember*. The plugin refuses to store one when `secrets.protection` is not `os-keyring`. Profiles in plugin storage hold no secrets. | `src/worker/keystore.ts`, `test/keystore.test.ts`, `test/worker.test.ts` |
| Token theft at rest | The Microsoft refresh token is read from disk | MSAL's cache is persisted only in Orca's encrypted secrets, and only with the OS keyring. Azure CLI tokens are kept in memory only. **Sign out** deletes the cache. | `src/worker/auth/msal.ts`, `test/entra.test.ts` |
| Secret exposure in the UI | A password or token reaches the panel, the editor, a log or an error | Only the worker reads secrets. Panel and editor frames are audited never to touch the secrets API. Errors carry fixed messages plus the server's own error text, never connection strings. No `console` output in the source. | `src/shared/errors.ts`, `scripts/audit.mjs`, tests that look for the password in every answer |
| Password sent to the wrong server | Editing a connection's host, port or user sends the saved password somewhere new | A saved password is never used after the destination changes until you type it again. Saving and connecting are serialized, and a connection attempt is bound to the profile version it started with. | `src/worker/runtime.ts` (`destinationChanged`, `secretFor`), `test/worker.test.ts` |
| Interception | Credentials or data are read on the network | TLS `verify-full` by default (certificate and host name). Modes that skip checks are not offered, and the audit fails the build if one appears. Entra connections cannot turn TLS off. A custom CA certificate can be added per connection. | `src/worker/db/connect.ts`, `src/worker/profiles.ts`, `scripts/audit.mjs` |
| Data or names committed to git | Query files with your table names end up in a repository | Query files store only connection and database **names**, never hosts, users or passwords. **View Data** / **Query Tool** write into `.pgstudio/`, which gets its own `.gitignore` (`*`). The repository's CI runs gitleaks, and `scripts/audit.mjs` checks a private, git-ignored denylist of your own identifiers before you push. | `src/worker/files.ts`, `test/files.test.ts`, `.github/workflows/ci.yml` |
| Writing outside the workspace | A crafted table or connection name makes the plugin write somewhere else | File names keep only `A–Z a–z 0–9 _ -`. Files are created exclusively (never overwritten). The plugin refuses a `.pgstudio` that is a file, or a link resolving outside the workspace, and refuses remote (SSH) workspaces. Only `src/worker/files.ts` may use the file system. | `src/worker/files.ts`, `scripts/audit.mjs`, `test/files.test.ts` |
| Header spoofing | A name containing a line break adds a fake `-- database:` line and retargets a query | Names are stripped of line breaks (including U+2028/U+2029), connection names cannot contain them, and the header is parsed line by line. | `src/editor/header.ts`, `src/worker/profiles.ts`, `test/header.test.ts` |
| Markup injection | A table name, value or server message injects HTML | All text is set with `textContent`. `innerHTML`, `eval` and `new Function` do not appear in the source or the bundles (postgres.js's code generation is patched out at build time). Frames have no network access. | `scripts/audit.mjs`, `scripts/build.mjs` |
| Oversized results | A huge result exhausts memory | Results are streamed through a cursor and paged. Per-cell (10,000 chars), per-result and plugin-wide (256M chars) budgets, a row limit, at most 20 Query Tool sessions and 8 pools. | `src/worker/db/runner.ts`, `test/runner.test.ts` |
| Supply chain | A dependency is compromised | Dependencies are pinned exactly, installed with `--ignore-scripts`, and bundled into `dist/`. CI rebuilds and fails if `dist/` differs from a fresh build of `src/`. Every bundled package is listed in `THIRD_PARTY_NOTICES.md`, which is generated from the bundles and checked in CI. GitHub Actions are pinned by commit. | `scripts/verify-build.mjs`, `scripts/notices.mjs`, `.github/workflows/ci.yml` |

## Guards against accidents (not a security boundary)

These checks catch mistakes. They are **not** a way to give untrusted people safe access to a
database.

- **Confirmations.** Before `DELETE`/`UPDATE` without `WHERE` (also inside `WITH`), `TRUNCATE` and
  `DROP`, the Query Tool asks *"Are you sure?"*. Connections marked *production* also ask before
  `ALTER`, `GRANT`/`REVOKE`, `MERGE`, `DO`/`CALL`/`EXECUTE`, `COPY FROM`, `VACUUM FULL`,
  `CREATE OR REPLACE` and similar. The worker checks again before connecting, so a bug in the editor
  cannot skip it. But SQL is too rich to judge completely from its text: a function, procedure,
  trigger or rule can change data from a statement that looks harmless.
- **Read-only connections** open sessions with `default_transaction_read_only = on`, and the worker
  refuses scripts that try to turn it off (`READ WRITE`, `*_read_only` settings, `set_config(…)`, `DO`
  blocks with dynamic `EXECUTE`). A function that is `SECURITY DEFINER`, or one that runs its own
  connection (for example `dblink`), can still write.

**For a hard guarantee, use the database's own permissions:** connect with a role that has only the
rights it needs, for example:

```sql
create role reporting login password '…';
grant connect on database shop to reporting;
grant usage on schema public to reporting;
grant select on all tables in schema public to reporting;
```

## Known limitations

- **The worker is a normal program.** Orca runs `trusted-worker` plugins as a Node.js process with
  your user account's access, and labels this "Full access". PostgreSQL Studio's worker uses
  `node:child_process` only to run `az` for Entra tokens (`src/worker/auth/azcli.ts`), `node:http`
  only for MSAL's sign-in loopback on 127.0.0.1 (`src/worker/auth/msal.ts`), and `node:fs` only to
  create query files (`src/worker/files.ts`). `scripts/audit.mjs` enforces where each is allowed.
- **Workspace permissions are broad.** To open a query tab, Orca's `workspace:write` permission is
  needed. It also covers renaming workspaces, focusing terminals and running Orca's built-in commands.
  PostgreSQL Studio WSL calls `workspace.readContext`, `workspace.list` and `editor.open`. On Windows it also runs the Orca CLI shipped with the app to list WSL environments and worktrees and open generated query files in the matching WSL worktree. These calls pass names and paths, never database credentials or SQL.
- **Query files are plain files.** They contain the SQL you write. They are git-ignored inside
  `.pgstudio/`, but a repository that already commits its own `.pgstudio/.gitignore` keeps that file
  as it is. Copies you save elsewhere are yours to manage.
- **A narrow race on `.pgstudio`.** A program that can already write to your workspace could swap
  `.pgstudio` for a link between the plugin's check and its write. It could then make the plugin
  create a new query file (never overwrite one) in a folder of its choosing.
- **Orca's own access model.** Orca lets a plugin's panel and editor call the secrets API too.
  PostgreSQL Studio's frames never do, and the audit fails the build if they try.

## Check it yourself

1. **Read the worker.** `src/worker/` is the only code that touches secrets, the network or the disk.
   Start with `runtime.ts`, `keystore.ts`, `db/connect.ts` and `files.ts`.
2. **Run the checks.** `npm run check` runs the static audit, the typecheck, the `dist/` rebuild
   check, the notices check, the tests and Orca's validator.
3. **See where secrets are.** Orca keeps them in an encrypted file in its own data folder, for
   example `%APPDATA%\orca\plugins-data\<plugin-key>\secrets.json.enc` on Windows. They are never in
   your project folder. Orca, not the plugin, records each secret write, with only the slot name
   (such as `pw:<connection id>` or `msal-cache`), in `plugins-data/audit.log`.
4. **See what the server sees.** Every session sets `application_name = 'PostgreSQL Studio'`, so you
   can find it in `pg_stat_activity`.
