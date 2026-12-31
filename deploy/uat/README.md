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
