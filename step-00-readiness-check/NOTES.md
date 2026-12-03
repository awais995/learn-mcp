# Step 00 notes: readiness check

Date: 3 December 2026

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | v26.8.2 |
| npm | 11.7.0 |
| Git | 2.56.1.windows.1 |
| Wrangler | 4.170.0 |

## Results

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes | Nothing. Forked and cloned in GitHub Desktop, read the `NOTES.md` diff, committed `step-00: readiness check`, tagged `step-00-done` and pushed both myself. |
| 2. The terminal | Yes | Nothing. All four version commands printed a version. `$env:STOCKROOM_ENV = "dev"` printed `dev`, and a new PowerShell window printed nothing, because the variable was set only for that one terminal session, not saved for new ones. |
| 3. Reading TypeScript | Yes | Nothing. Answered all three questions on paper and marked them against "Check your answers". |
| 4. HTTP, JSON and APIs | Yes | Nothing. `curl.exe -i` returned status 200, `content-type: application/json; charset=utf-8` and `"default_branch": "main"`. A repo that doesn't exist gives 404. |
| 5. SQL basics | Yes | Nothing. Predicted `Karachi Foods \| 500` and marked it against "Check your answer". |
| 6. Keeping secrets safe | Yes | Nothing. Found `.dev.vars` in `.gitignore`. Locally from `.dev.vars`, in production from `wrangler secret put NEON_URL`, and for a leaked key, rotate it first. |
| 7. Working with Claude in a Claude project | Yes | Nothing. Project has my local folder, my fork and "never commit or push". The `build-mcp-server` skill recommended a remote server over streamable HTTP on Cloudflare Workers and edited no files. Claude listed the permissions, folders and accounts it can use in this thread, and I checked them against my settings. GitHub Desktop shows no commit I didn't make. |
