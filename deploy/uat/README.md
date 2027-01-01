# UAT automatic deploy

Push to `main` -> GitHub runs the tests -> only when they pass, the runner on the UAT server leaves a request ->
the scheduled task "Namra UAT Deploy" (every minute) backs up the database, updates the code, runs `db:migrate`,
restarts the API and checks its health. If something fails, the previous code goes back and the GitHub run turns red.

- First setup on the server, as Administrator: `install.ps1`, then `install-runners.ps1`.
- After a change in `deploy.ps1` or `request.ps1`: run `install.ps1` again. The task uses its own copies.
- Database scripts: push `uat_device_database` first, then the server. They are applied with the next server deploy.
- Database changes are not undone automatically. The last 10 backups are in `C:\apps\namra-data\backups`.
- `.env` is never changed. After editing it: `Restart-Service NamraApi`.
- Log: `C:\apps\namra-data\logs\deploy.log`.
- Testing from any network: `test-link.ps1` locks the API and prints one secret link. A phone that opens it once works for 30 days.
  Run it again for a new link (old phones stop). Open port 443 in AWS only while this lock is on.
