# Moving DasCNC from Supabase to the local server

Everything runs on the server in an **elevated PowerShell**. Paths assume the app is at
`C:\apps\das-cnc` (deployed from git as usual). Nothing here changes production until
step C4 sets `DB_MODE=local`; rolling back is setting it back.

## A. One-time install (any day before cutover)

0. **Check the Supabase Postgres version**: Supabase Dashboard > Project Settings >
   Infrastructure. Install the **same major version** locally. The scripts default to 16;
   for 17 pass `-PgBin 'C:\Program Files\PostgreSQL\17\bin'` / `-ServiceName postgresql-x64-17`
   / `-PostgresService postgresql-x64-17` and use `...\17\bin` paths below.
1. Install PostgreSQL (EDB Windows installer), data directory `C:\apps\pgdata`, port 5432.
   Choose a strong `postgres` password and store it in your password manager.
2. Download into `C:\apps\tools\`: PostgREST (Windows x64 zip into `postgrest\`), and 7-Zip
   (installer, default path).
3. Configure Postgres (tuning, localhost-only, SCRAM, WAL archiving):
   ```powershell
   cd C:\apps\das-cnc\deploy\postgres
   .\configure-postgres.ps1
   ```
4. Create roles and the database. Generate two passwords and one 64+ character JWT secret:
   ```powershell
   function New-Secret([int]$Bytes) {
     $b = New-Object byte[] $Bytes
     [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
     [Convert]::ToBase64String($b) -replace '[+/=]', ''
   }
   $owner = New-Secret 24; $auth = New-Secret 24; $jwt = New-Secret 64
   $env:PGPASSWORD = '<postgres password>'
   & 'C:\Program Files\PostgreSQL\17\bin\psql.exe' -h 127.0.0.1 -U postgres -v owner_pw="'$owner'" -v auth_pw="'$auth'" -f roles.sql
   .\configure-postgrest.ps1 -AuthenticatorPassword $auth -JwtSecret $jwt -ServiceAccountPassword '<svc_dascnc password>'
   .\firewall.ps1
   ..\iis\configure-logging.ps1
   $owner; $jwt   # save both in the password manager, then close this window
   ```
5. Add to `C:\apps\das-cnc\server\.env` (do **not** add `DB_MODE` yet):
   ```
   PGRST_URL=http://127.0.0.1:3010
   PGRST_JWT_SECRET=<$jwt from step 4>
   STORAGE_ROOT=C:\apps\das-cnc-data\storage
   HOST=127.0.0.1
   SUPABASE_DB_URL=<Supabase Dashboard > Connect > Session pooler URI, with the DB password>
   ```
   Create `C:\apps\das-cnc-data\storage` and give `svc_dascnc` Modify rights on it:
   `icacls C:\apps\das-cnc-data /grant "svc_dascnc:(OI)(CI)M"`.
   Restart the API (`nssm restart DasCncApi`); it still uses Supabase.

## B. Rehearsal (do at least once, e.g. a week before)

```powershell
cd C:\apps\das-cnc\server
.\scripts\migrate\dumpSupabase.ps1                       # note any "-Extensions" warning
.\scripts\migrate\restoreLocal.ps1 -DumpFile C:\apps\backups\migration\supabase_public_<stamp>.dump
$env:PGPASSWORD = '<dascnc_owner password>'
& 'C:\Program Files\PostgreSQL\17\bin\psql.exe' -h 127.0.0.1 -U dascnc_owner -d dascnc -f .\scripts\migrate\rewriteStorageUrls.sql
node .\scripts\migrate\copyStorage.js                    # ~340 MB, 6 buckets
node .\scripts\migrate\verifyMigration.js --allow-drift  # drift = rows written since the dump
.\scripts\migrate\startRehearsalApi.ps1                  # second API on :3002, UI on http://localhost:4173
```

Click through in the browser on the server, logged in as an admin:
attendance (today + a past day, employee detail page photos), GIRN create + inspection
document upload, purchase invoice upload + OCR + retry OCR, PO and sales invoice PDFs,
masters with images/files, image library, supplier ISO certificate, payroll page.
Open a second tab and confirm live updates (Socket.IO) arrive. Fix anything that fails
before booking the cutover.

Until cutover, keep Supabase usage low: avoid bulk exports and repeated rehearsal dumps.

## C. Cutover evening (before 11 January)

1. Tell users the app is down for ~30 minutes. Stop the API so nothing writes to Supabase:
   `nssm stop DasCncApi`
2. Final copy:
   ```powershell
   cd C:\apps\das-cnc\server
   .\scripts\migrate\dumpSupabase.ps1
   .\scripts\migrate\restoreLocal.ps1 -DumpFile <new dump> -Recreate
   & 'C:\Program Files\PostgreSQL\17\bin\psql.exe' -h 127.0.0.1 -U dascnc_owner -d dascnc -f .\scripts\migrate\rewriteStorageUrls.sql
   node .\scripts\migrate\copyStorage.js        # delta: only new/changed files download
   ```
3. `node .\scripts\migrate\verifyMigration.js` (strict). Every check must pass.
4. Switch: add `DB_MODE=local` to `server\.env`, then `nssm start DasCncApi`.
5. Smoke test from an office PC through IIS: log in, today's attendance, open an employee
   photo, an invoice PDF, upload a test file. On the server,
   `Invoke-RestMethod http://127.0.0.1:3001/health | ConvertTo-Json` must show `"mode": "local"` and `"ok": true`.
   Watch for a biometric sync within a few minutes and a live update in a second tab.
6. Turn on backups:
   ```powershell
   cd C:\apps\das-cnc\deploy\backup
   .\register-backup-tasks.ps1 -OffsiteTarget E:\dascnc-offsite   # USB drive or \\PC\share
   schtasks /Run /TN "DasCNC\Backup nightly"
   schtasks /Run /TN "DasCNC\Backup base weekly"
   ```
   Write down the offsite passphrase it prints and keep it off the server.
7. Remove `SUPABASE_DB_URL` from `server\.env` (keep `SUPABASE_URL` / keys for rollback).

## D. Rollback (first 30 days)

Remove `DB_MODE=local` from `server\.env` and `nssm restart DasCncApi`. The app is back on
Supabase as it was at cutover; anything entered after cutover must be re-entered, and
files uploaded after cutover stay only on the server.

Keep the Supabase project untouched (not paused, not deleted) for 30 days. After that,
download a final Supabase backup for the archive and downgrade or delete the project.

## E. Day-to-day after cutover

- New SQL migrations: `deploy\postgres\apply-migrations.ps1` (asks for the `dascnc_owner`
  password, dumps the database to `C:\apps\backups\db\pre-migration`, applies each pending
  file in its own transaction, re-grants, reloads PostgREST). Auto deploy runs it when a
  pushed commit adds files to `server\migrations`. `-ListPending` shows what would run.
- Backups: logs in `C:\apps\logs\backup`; failures appear in Event Viewer > Application,
  source `DasCncBackup`. `C:\apps\backups\last-nightly-success.txt` shows the last good night.
- Monthly restore test runs automatically on the 1st; result in
  `C:\apps\backups\last-restore-test-success.txt`.
