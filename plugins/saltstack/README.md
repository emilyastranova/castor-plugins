# SaltStack minions

Run Castor's command cards and playbook steps on **Salt minions**, through the Salt master's REST
API (salt-api, `rest_cherrypy`). Each minion you add is a Castor agent: cards pick it by name or
tag, project limits apply, and its output, results and artifacts come back like any agent's.

- **Machines:** the minions of the target (default `*`) that answer `grains.items`. Agents →
  **Add from a plugin** → **Salt minion** lists them; tick the ones to add.
- **Tags** come from grains (`os:Ubuntu`, `roles:web`…, the grains are a setting) and are kept up to
  date every 10 minutes; tags you add yourself stay.
- **Jobs** run as `cmd.run_all` in their own directory (`CASTOR_WORK`, under the job directory
  setting), started asynchronously so **cancel** works (`saltutil.kill_job`). Salt doesn't stream
  output: it comes when the job ends.
- **Variables** reach the minion in the API call's `env` (and variable files are written from it),
  never in a command line, and are removed afterwards. Castor masks secrets in the output.
- **Tools:** a command's tool is checked on the minion with its host check; with **Install tools**
  on, a missing one is installed with the tool's install command. Container-only tools can't run
  here (minions run shell commands).
- **Windows minions** (Salt's `kernel` grain is `Windows`) run commands in **PowerShell** (Windows
  PowerShell or `pwsh`, whichever Salt finds as `powershell`), in their own directory under
  `C:\ProgramData\castor` (a setting). Write the command for PowerShell (`whoami`,
  `Get-Service`, `nmap.exe -oX scan.xml …`); the job's variables are PowerShell variables too, so a
  library command's `"${CASTOR_WORK}"` and `"${CASTOR_VAR_…}"` work as they do in sh, though most
  library commands are written for sh. The exit code is the last command's, as in sh. The variable
  files' folder is readable only by the minion's account, SYSTEM and Administrators.
- **Artifacts:** the files a command declares, and anything under `artifacts/`, are sent back
  (up to 20 MB each).

**Runs sandboxed.** It asks Castor for nothing; its only network is the Salt API host you set.

## Set up

1. salt-api on the master, and an external-auth user allowed `cmd.run_all`, `grains.items` and
   `saltutil.kill_job` on the minions (and `@jobs` for `/jobs`). In the master config:

   ```yaml
   # Salt 3006 and later: the clients the plugin uses. `runner` too, because
   # GET /jobs/<jid> goes through it (without it: 400 Client disabled: 'runner').
   netapi_enable_clients:
     - local
     - local_async
     - runner

   external_auth:
     file:
       ^filename: /etc/salt/castor-users
       ^hashtype: sha256
       castor:
         - 'web*':
           - cmd.run_all
           - grains.items
           - saltutil.kill_job
         - '@jobs'
   ```

   with `/etc/salt/castor-users` holding `castor:<sha256 of the password>` (readable by the `salt`
   user only). `file` is used here because the Debian and onedir packages run the master as the
   unprivileged `salt` user, which can't read `/etc/shadow`, so `pam` can't check passwords; `pam`,
   `ldap` and the others work where the master can use them (set **External auth** to match).

2. Install the plugin (Settings → Plugins), set the **Salt API URL**, **Username**, **Password**
   and **External auth**, and turn it on.

   salt-api's certificate must be one the plugin trusts. A publicly trusted one needs nothing more.
   For one from a private or internal CA (a `*.internal` or `*.lan` master), paste the CA's
   certificate into **CA certificate (PEM)**. Adding the CA to the host's or the server container's
   trust store doesn't help: plugins use Deno's own list of CAs, and Castor doesn't hand them its
   environment (so `DENO_CERT` doesn't reach them either).
3. Agents → **Add from a plugin** → **Salt minion**: pick minions, tags and projects.

## Work on it

```bash
cd plugins/saltstack
deno task check
deno task test     # against a fake salt-api
```
