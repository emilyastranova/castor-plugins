/**
 * Running one Castor job on a minion: its directory, its variable files (written from the request
 * body, never a command line), the tool's check (and install, if allowed), the command through
 * cmd.run_all (asynchronously, so it can be cancelled), its output, and the files to send back.
 * Linux and other Unix minions get sh; Windows minions get PowerShell (`Helpers` says how).
 */
import { jobDir, psq, q, type RunResult, type Salt, SaltError, type SaltSettings, type ShellName } from "./salt.ts";

export interface Job {
  id: string;
  command: string;
  runtime: "host" | "container";
  env: Record<string, string>;
  files: { path: string; env: string; mode: number; data: string }[];
  timeoutS: number | null;
  tool: { name: string; image: string | null; check: string; install: string } | null;
  artifacts: string[];
}

export interface IO {
  log(data: string, stream?: "stdout" | "stderr"): void;
  artifact(name: string, content: Uint8Array | string, contentType?: string): Promise<void>;
  signal: AbortSignal;
}

export interface Result {
  exitCode: number | null;
  error?: string;
}

const MAX_ARTIFACT = 20 * 1024 * 1024;

function decode(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function encode(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** The helper commands for one kind of minion. File contents and values always travel in the call's
 *  env (CASTOR_FILE_PATH, CASTOR_FILE_DATA), never in a command line. */
export interface Helpers {
  shell: ShellName;
  dir(s: SaltSettings, jobId: string): string;
  /** A path under the job's directory from a relative one ("a/b"). */
  join(dir: string, rel: string): string;
  /** The job's directory, and its .castor/ that only the minion's account (and admins) can read. */
  makeDirs(dir: string): string;
  writeFile(mode: number): string;
  removeSecrets(dir: string): string;
  /** Prints the files matching the patterns, one per line (run in the job's directory). */
  list(patterns: string[]): string;
  /** A listed line as a path relative to the job's directory, "/" separated. */
  relative(line: string, dir: string): string;
  size(path: string): string;
  read(path: string): string;
  /** The command as it runs, and a script to write first (under .castor/) if it needs one. */
  command(job: Job, dir: string, env: Record<string, string>): { cmd: string; script?: { path: string; text: string } };
}

export const sh: Helpers = {
  shell: "sh",
  dir: (s, id) => jobDir(s.workdir, id),
  join: (dir, rel) => `${dir}/${rel}`,
  makeDirs: (dir) => `mkdir -p ${q(dir)} && mkdir -p -m 700 ${q(dir + "/.castor")}`,
  writeFile: (mode) =>
    `umask 077; mkdir -p "$(dirname "$CASTOR_FILE_PATH")" && printf %s "$CASTOR_FILE_DATA" | base64 -d > "$CASTOR_FILE_PATH" && chmod ${(mode || 0o600).toString(8)} "$CASTOR_FILE_PATH"`,
  removeSecrets: (dir) => `rm -rf ${q(dir + "/.castor")}`,
  list: (patterns) =>
    patterns.map((p) =>
      p.endsWith("/**")
        ? `[ -d ${q(p.slice(0, -3))} ] && find ${q(p.slice(0, -3))} -type f`
        : `for f in ${p.split("/").map((part) => (/[*?[]/.test(part) ? part.replace(/[^A-Za-z0-9*?[\]._-]/g, "") : q(part))).join("/")}; do [ -f "$f" ] && [ ! -L "$f" ] && echo "$f"; done`
    ).map((f) => `{ ${f}; } 2>/dev/null`).join("; ") + "; true",
  relative: (line) => line.replace(/^\.\//, ""),
  size: (path) => `stat -c %s ${q(path)}`,
  read: (path) => `base64 < ${q(path)}`,
  command: (job) => ({ cmd: job.command }),
};

/** A PowerShell helper, `& { … }`: with errors stopping it (a non-zero exit) unless said. Only
 *  single-quoted strings in them, so every Salt version (3006 on) passes them through the same way. */
const ps = (body: string, onError: "Stop" | "SilentlyContinue" = "Stop") => `& { $ErrorActionPreference = '${onError}'; ${body} }`;
const FILES_ONLY = "Where-Object { -not $_.PSIsContainer -and -not ($_.Attributes -band 1024) }"; // 1024: ReparsePoint (links)

export const powershell: Helpers = {
  shell: "powershell",
  dir: (s, id) => jobDir(s.windows_workdir, id, true),
  join: (dir, rel) => `${dir}\\${rel.replaceAll("/", "\\")}`,
  // .castor\ inherits nothing (ProgramData lets every local user read): only this account, SYSTEM
  // and Administrators.
  makeDirs: (dir) =>
    ps(
      `$c = ${psq(dir + "\\.castor")}; [IO.Directory]::CreateDirectory($c) | Out-Null; ` +
        `$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ` +
        `icacls $c /inheritance:r /grant:r ('*' + $me + ':(OI)(CI)F') '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null; ` +
        `if ($LASTEXITCODE) { exit $LASTEXITCODE }`,
    ),
  writeFile: () =>
    ps(
      `$p = $env:CASTOR_FILE_PATH; [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($p)) | Out-Null; ` +
        `[IO.File]::WriteAllBytes($p, [Convert]::FromBase64String($env:CASTOR_FILE_DATA))`,
    ),
  removeSecrets: (dir) => ps(`Remove-Item -LiteralPath ${psq(dir + "\\.castor")} -Recurse -Force`, "SilentlyContinue"),
  list: (patterns) =>
    ps(
      patterns.map((p) => {
        if (p.endsWith("/**")) {
          const d = psq(p.slice(0, -3).replaceAll("/", "\\"));
          return `if (Test-Path -LiteralPath ${d} -PathType Container) { Get-ChildItem -LiteralPath ${d} -Recurse -File -Force | ${FILES_ONLY} | ForEach-Object { $_.FullName } }`;
        }
        // A part with * or ? stays a wildcard (plain characters only); other parts are literal.
        const path = p.split("/").map((part) =>
          /[*?]/.test(part) ? part.replace(/[^A-Za-z0-9*?._-]/g, "") : part.replace(/[`[\]*?]/g, (c) => "`" + c)
        ).join("\\");
        return `Get-Item -Path ${psq(path)} -Force | ${FILES_ONLY} | ForEach-Object { $_.FullName }`;
      }).join("; "),
      "SilentlyContinue",
    ),
  relative: (line, dir) => {
    const prefix = dir.toLowerCase() + "\\";
    return (line.toLowerCase().startsWith(prefix) ? line.slice(prefix.length) : line).replaceAll("\\", "/");
  },
  size: (path) => ps(`(Get-Item -LiteralPath ${psq(path)} -Force).Length`),
  read: (path) => ps(`[Convert]::ToBase64String([IO.File]::ReadAllBytes(${psq(path)}))`),
  // The command is written to .castor\command.ps1 and runs as a script block (the execution policy
  // doesn't apply to those). The job's variables are PowerShell variables too, so "${CASTOR_WORK}" and
  // "${CASTOR_VAR_…}" in a library command mean what they mean in sh. Exit code: the last command's.
  command: (job, dir, env) => {
    const names = Object.keys(env).filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
    const text = [
      "$ProgressPreference = 'SilentlyContinue'",
      "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}",
      `foreach ($castorName in @(${names.map(psq).join(", ")})) { Set-Variable -Name $castorName -Value ([Environment]::GetEnvironmentVariable($castorName)) }`,
      job.command,
      "$castorOk = $?; $castorCode = $LASTEXITCODE",
      "if ($castorOk) { exit 0 } elseif ($castorCode) { exit $castorCode } else { exit 1 }",
      "",
    ].join("\n");
    const path = `${dir}\\.castor\\command.ps1`;
    return { cmd: `& ([ScriptBlock]::Create([IO.File]::ReadAllText(${psq(path)})))`, script: { path, text } };
  },
};

async function ok(salt: Salt, h: Helpers, minion: string, cmd: string, what: string, env?: Record<string, string>): Promise<RunResult> {
  const r = await salt.run(minion, cmd, { env, shell: h.shell });
  if (r.retcode !== 0) throw new SaltError(`${what} on ${minion}: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.retcode}`}`);
  return r;
}

export async function runOnMinion(salt: Salt, s: SaltSettings, minion: string, job: Job, io: IO, pollMs = 2000, windows = false): Promise<Result> {
  if (job.runtime === "container") {
    return { exitCode: null, error: "Salt minions run shell commands here, not containers: give the command a tool with a host install" };
  }
  const h = windows ? powershell : sh;
  const dir = h.dir(s, job.id);
  const env: Record<string, string> = { ...job.env, CASTOR_WORK: dir };
  try {
    await ok(salt, h, minion, h.makeDirs(dir), "making the job's directory");
    for (const f of job.files) {
      const rel = f.path.replace(/^\/+/, "");
      if (!rel.startsWith(".castor/") || rel.split("/").includes("..")) throw new SaltError(`refusing a variable file outside the job: ${f.path}`);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(f.env)) throw new SaltError(`not a variable name: ${f.env}`);
      const path = h.join(dir, rel);
      // The value goes in the call's env (the API request's body), never in the command line.
      await ok(salt, h, minion, h.writeFile(f.mode), "writing a variable file", { CASTOR_FILE_PATH: path, CASTOR_FILE_DATA: f.data });
      env[f.env] = path;
    }
    if (job.tool) {
      const t = job.tool;
      if (!t.check) {
        return { exitCode: null, error: `${t.name} comes as a container image only, and Salt minions run shell commands here: add a host install to the tool` };
      }
      let found = await salt.run(minion, t.check, { shell: h.shell });
      if (found.retcode !== 0 && s.install_tools && t.install) {
        io.log(`[salt] ${t.name} isn't on ${minion}: installing it\n`, "stderr");
        const installed = await salt.run(minion, t.install, { shell: h.shell });
        io.log(installed.stdout + installed.stderr, "stderr");
        found = await salt.run(minion, t.check, { shell: h.shell });
      }
      if (found.retcode !== 0) {
        return { exitCode: null, error: `${t.name} isn't on ${minion}${t.install ? ` (to install it: ${t.install}; or turn on the plugin's "Install tools")` : ""}` };
      }
    }
    const { cmd, script } = h.command(job, dir, env);
    if (script) await ok(salt, h, minion, h.writeFile(0o600), "writing the command", { CASTOR_FILE_PATH: script.path, CASTOR_FILE_DATA: encode(script.text) });
    if (io.signal.aborted) return { exitCode: null, error: "cancelled" };
    const jid = await salt.start(minion, cmd, { cwd: dir, env, timeout: job.timeoutS, shell: h.shell });
    io.log(`[salt] job ${jid} on ${minion} (its output comes when it ends)\n`, "stderr");
    let result: RunResult | null = null;
    while (!result) {
      if (io.signal.aborted) {
        await salt.kill(minion, jid).catch(() => {});
        return { exitCode: null, error: "cancelled" };
      }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, pollMs);
        io.signal.addEventListener("abort", () => (clearTimeout(t), resolve(null)), { once: true });
      });
      result = await salt.result(jid, minion);
    }
    if (result.stdout) io.log(result.stdout.endsWith("\n") ? result.stdout : result.stdout + "\n");
    if (result.stderr) io.log(result.stderr.endsWith("\n") ? result.stderr : result.stderr + "\n", "stderr");
    await collect(salt, minion, dir, job.artifacts, io, h);
    return { exitCode: result.retcode };
  } catch (err) {
    return { exitCode: null, error: err instanceof Error ? err.message : String(err) };
  } finally {
    await salt.run(minion, h.removeSecrets(dir), { shell: h.shell }).catch(() => {});
  }
}

/** The job's files Castor wants back ("scan.xml", "artifacts/**"), as artifacts. */
export async function collect(salt: Salt, minion: string, dir: string, patterns: string[], io: IO, h: Helpers = sh): Promise<void> {
  if (!patterns.length) return;
  const listed = await salt.run(minion, h.list(patterns), { cwd: dir, shell: h.shell });
  const files = [
    ...new Set(listed.stdout.split("\n").map((l) => h.relative(l.trim(), dir)).filter((l) => l && !l.startsWith(".castor/") && !l.split("/").includes(".."))),
  ];
  for (const rel of files) {
    const size = Number((await salt.run(minion, h.size(rel), { cwd: dir, shell: h.shell })).stdout.trim());
    if (!(size <= MAX_ARTIFACT)) {
      io.log(`[salt] skipped ${rel}: over ${MAX_ARTIFACT / 1024 / 1024} MB\n`, "stderr");
      continue;
    }
    const b = await salt.run(minion, h.read(rel), { cwd: dir, shell: h.shell });
    if (b.retcode !== 0) continue;
    await io.artifact(rel, decode(b.stdout));
  }
}
