# Docker Management Extension — Design Document

Status: draft for review (2026-12-24)
Branch base: `feat/docker-ui` (PR #6). Nothing here lands before PR #6 is merged; each phase is its own branch + PR from `dev`.
Related: `src-tauri/src/docker.rs`, `src/components/DockerPage.tsx`, `src/store/dockerStore.ts`, `docs/USER-GUIDE.md#docker-containers`, `docs/TROUBLESHOOTING.md` Issue #35, Help → Docker.

## 1. Goals

Take the Docker page from read-and-delete to a 1Panel / 宝塔-class management surface, scoped to *Docker Engine running inside one WSL distribution*:

- Create and edit containers through a form instead of a terminal (ports, mounts, env, network, limits, restart policy, command override).
- Create volumes and networks; rename containers; open a console inside a container.
- Pull images with live progress.
- Compose stacks ("编排"): author/edit a `docker-compose.yaml`, then up / down / restart / pull / logs, plus a small offline template catalogue.
- Engine configuration: read and write `/etc/docker/daemon.json` (registry mirrors, insecure registries, log rotation, live-restore), `docker system df` disk view, prune, and `docker login` via stdin.

## 2. Non-goals

- Swarm, Kubernetes, build-a-context image building, volume-driver plugin management, rootless-daemon provisioning, Docker Desktop's Windows-side settings.
- An in-app interactive terminal (PTY over `docker exec -it`). Handing the exec to Windows Terminal is enough for v1 and already supported by the terminal executor.
- Editing arbitrary paths inside the distribution. File writes are confined to app-owned directories in v1.

## 3. Constraints already fixed by the codebase (verified)

1. **No shell for Docker operations.** Every call goes through `WslCommandExecutor::exec_program` (`wsl -d X --exec program args...`), so a user value can never be reinterpreted as a shell word. All new write commands keep this. `validate_ref` (rejects empty, whitespace, leading `-`, >256 chars) stays the base guard; a value that begins with `-` must never reach argv as a positional argument.
2. **One operation = one `wsl.exe` spawn.** Reads are already batched into a single snapshot script; new writes are inherently one-shot so they cost nothing extra. Nothing in this design adds polling.
3. **Streaming has an existing discipline.** `docker_stats_start` established the pattern: `tauri::ipc::Channel`, session ids issued by the frontend, `STATS_GENERATION` ownership per spawn, `StartGuard` so a cancelled start cannot outlive itself, epoch bump on window close. Any new stream (image pull, compose logs) generalises `StatsHub` rather than inventing a second mechanism.
4. **Privileged file writes inside a distro already have a passwordless path.** `WslCommandExecutor::exec_as_root` (`wsl -d X -u root -- sh -c ...`) is what writes `/etc/wsl.conf` today. Any local Windows user who can run `wsl.exe` can already run `wsl -d X -u root`, so this grants no privilege the user does not already hold. See decision **D1** — it is the only open product question in this document.
5. **Long `wsl.exe` calls are the real latency.** A warm spawn is tens of milliseconds; a cold one (distro just started) is seconds. Forms must not re-query on every keystroke; only on submit and on demand.
6. **15 locales, English fallback.** Every user-visible string needs a `docker.json` key in all 15 files, and this design adds a parity test so that requirement stops being manual.

## 4. Phase and PR split

| PR | Contents | Depends on |
| --- | --- | --- |
| **PR-1 — Create & control** | `docker run` form, `docker update`, `docker rename`, volume create, network create, image pull with progress, container console, `docker system df` chip + prune | PR #6 |
| **PR-2 — Compose** | Stacks tab, file editor + validation, up/down/restart/pull/logs, 8 offline templates, compose availability detection | PR-1 (reuses the stream helper) |
| **PR-3 — Engine config** | `daemon.json` viewer/editor, registry mirrors and log rotation presets, restart-engine action, `docker login` via stdin, disk cleanup dialog with filters | PR-1 (needs the root + stdin executor method) |

PR-1 is the largest but the most mechanical; PR-2 is the most valuable for "编排"; PR-3 is the only phase that touches privileged state, so it goes last and gets the most review attention.

## 5. PR-1 command surface

### 5.1 New spec types

```rust
pub struct ContainerCreateSpec {
    pub image: String,                 // required, existing validate_image
    pub name: String,                  // ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$
    pub restart: Option<RestartPolicy>,// no | always | unless-stopped | on-failure[:max]
    pub ports: Vec<PortSpec>,          // host_ip?, host_port?, container_port, protocol
    pub mounts: Vec<MountSpec>,        // source, target, read_only, kind: bind|volume|tmpfs
    pub env: Vec<EnvSpec>,             // key: ^[A-Za-z_][A-Za-z0-9_]*$, value: free text
    pub env_files: Vec<String>,        // absolute in-distro paths, rejected in v1 UI
    pub networks: Vec<String>,         // network names/ids, validated
    pub network_aliases: Vec<String>,
    pub labels: Vec<EnvSpec>,          // reuse key/value shape
    pub command: Vec<String>,          // becomes `-- <args>`; first element may not start with '-'
    pub entrypoint: Option<String>,
    pub working_dir: Option<String>,
    pub user: Option<String>,          // uid | uid:gid | name[:group]
    pub hostname: Option<String>,
    pub memory: Option<String>,        // ^\d+(\.\d+)?[bkKMGT]?[bB]$  e.g. 512m
    pub memory_reservation: Option<String>,
    pub cpus: Option<String>,          // ^\d+(\.\d+)?$  e.g. 1.5
    pub cpuset: Option<String>,        // ^[0-9,-]+$
    pub privileged: bool,              // default false; confirm dialog when true
    pub auto_pull: bool,               // --pull missing
    pub publish_all: bool,             // -P
}
```

The command is built by a pure function so it can be unit-tested without WSL:

```rust
fn build_create_args(spec: &ContainerCreateSpec) -> Result<Vec<String>, DockerError>
```

Resulting argv:

```
docker run --detach --name <name> --restart <policy>
  [--pull missing] [-P]
  [-w <dir>] [-u <user>] [--hostname <h>] [--entrypoint <e>]
  [--memory <m>] [--memory-reservation <m>] [--cpus <c>] [--cpuset-cpus <cs>]
  [-e K=V]... [-v <src:dst[:ro]>]... [--mount type=volume,...]...
  [--network <net>] [--network-alias <a>]... [-l k=v]...
  [--privileged]
  <image> [-- <command>...]
```

Hard rules inside the builder:

- Every user-supplied string is a separate argv element. Nothing is concatenated with a space and nothing is quoted.
- Any user value that starts with `-` is rejected with `InvalidArgument` before it reaches argv, including values *inside* `K=V` pairs' keys and port components (so `--label -f=x` is impossible).
- `bind` mounts must be absolute paths (`^/`), reject `..` segments; `volume` mounts must satisfy `validate_ref`; `tmpfs` needs only a target.
- Windows-visible paths are legal inside WSL only as `/mnt/c/...`. The UI shows a warning (not an error) when a bind source is not under `/mnt/` and not under the distro's own filesystem, because the common failure is a path that exists on Windows but not in the distro.
- Bounds: ≤64 ports, ≤64 mounts, ≤128 env, ≤64 labels, ≤64 command words, ≤800 argv elements total. This keeps one spawn far below `ARG_MAX` (the same reason the snapshot script batches inspects at 100).
- `privileged: true` and `--publish-all` each require their own confirmation line in the dialog, not a silent checkbox.

### 5.2 Other create-side commands

| Command | argv | Notes |
| --- | --- | --- |
| `docker_container_update(distro, id, ContainerUpdateSpec)` | `docker update [--restart] [--memory] [--memory-swap] [--cpus] [--cpuset-cpus]` | Only the fields the user changed. Cannot change ports/env — the dialog says so and offers "Duplicate as new container" instead. |
| `docker_container_rename(distro, id, name)` | `docker rename <id> <name>` | name validated as above |
| `docker_volume_create(distro, name, driver, opts)` | `docker volume create --name <n> [--driver <d>] [-o k=v]` | |
| `docker_network_create(distro, NetworkCreateSpec)` | `docker network create [--driver] [--subnet] [--gateway] [--ip-range] [--internal] [--attachable] [--ipv6] [--label] <name>` | subnet/gateway validated as CIDR/IPv4 by the UI; Rust rejects `--`-leading values |
| `docker_image_pull_start(distro, image, session, Channel<PullEvent>)` / `docker_image_pull_stop(distro, session)` | `docker pull --progress plain <image>` | progress parsed line-per-layer; same lifecycle code as stats |
| `docker_exec_console(distro, id, shell)` | terminal executor: `docker exec -it <id> <shell>` | `shell` from an allowlist (`sh`, `bash`, `zsh`, `fish`); reuses `open_terminal_with_command` so it honours the user's configured terminal |
| `docker_system_df(distro)` | HTTP `/system/df` when the fast path applies, else parse `docker system df` table | `docker system df` has **no** `--format`, so the CLI fallback parses the table; the result is on-demand only (a "Disk usage" strip), never polled |
| `docker_prune_system(distro, scopes)` | `docker system prune [-a] [--volumes] -f` | confirm dialog listing what `-a`/`--volumes` will destroy |

### 5.3 Frontend shape

- `dockerService.ts`: one wrapper per command; `normalizeDockerError` already maps the IPC error shape.
- `dockerStore.ts`: create/update/rename go through the existing `perform(key, distro, run)` helper, which gives the cross-distro guard, the single `pendingAction` slot and the post-action refresh for free. No new store fields beyond `pendingAction` keys.
- Dialog state (form values, errors) stays inside the component; the store only owns "which action is running".
- All write affordances are hidden when `!engine.available` and disabled while `pendingAction` is set, exactly like the existing delete buttons.

### 5.4 The command preview

The create dialog shows the exact command that will run, assembled from the same builder:

```
docker run -d --name web --restart unless-stopped -p 127.0.0.1:8080:80/tcp -v db_data:/var/lib/mysql nginx:1.27
```

It is a preview, not a shell string the app executes, and it is deliberately not copyable-as-rooted-path (copying it is fine and useful). It catches the "did the form mean what I meant" class of mistakes, which is what 宝塔's UI mostly gets wrong.

## 6. PR-2 compose

### 6.1 Availability

`docker compose version` → v2 (plugin); else `docker-compose --version` → v1; else the Stacks tab shows an install hint (same panel pattern as the not-installed engine guidance, using a new `hint.composeMissing`). Rather than paying a separate spawn, the snapshot script grows a `@@COMPOSE:ok|err` section that runs `docker compose version >/dev/null 2>&1 || docker-compose --version >/dev/null 2>&1` and reports the binary name, so the Stacks tab is correct on first paint and one-shot.

### 6.2 Where the file lives

`$HOME/.wsl-ui/compose/<project>/docker-compose.yaml`, project name validated `^[a-z0-9][a-z0-9._-]{0,63}$`. The app constructs the path; the UI never sends an absolute path in v1, which removes "write anywhere in the distro" from the threat model. A "use an existing compose file" flow (path picker, read-only mode first) is a follow-up, not part of PR-2.

### 6.3 File I/O

Reading: `exec_program(distro, "cat", ["--", path])`. Writing needs stdin, so a new executor method:

```rust
fn exec_program_with_stdin(&self, distro: &str, id: Option<&str>, program: &str,
                          args: &[&str], stdin: &[u8], as_root: bool,
                          timeout_secs: u64) -> Result<CommandOutput, WslError>;
```

`real.rs` spawns `wsl -d X [-u root] --exec program args`, `Stdio::piped()` on stdin, writes the bytes, drops the writer (so the child sees EOF), waits with timeout — the same kill-then-wait discipline as `kill_child` for a stream that outlived its channel. `mock.rs` records the bytes so tests can assert them. Writing becomes `tee -- <path>`; creating the parent directory is one `mkdir -p -- <dir>` call.

### 6.4 Validation

No YAML parser dependency: the authoritative check is the engine's own.

1. On Save: `docker compose -p <project> -f <path> config --quiet`. Non-zero exit → the panel shows stderr (compose messages are precise: line/column, unknown field, missing image) and keeps the editor open.
2. `config --format json` (when available) → resolved service list shown as "what will run", which also lets the UI warn about a service that publishes a port already bound.

### 6.5 Commands

All go through one helper so the plugin-vs-v1 difference lives in a single place:

```
<binary> -p <project> -f <path> up --detach | down [-v] | restart | pull | ps --format json | logs --tail 200
```

`up`/`pull` can exceed the default timeout (image downloads), so they run on `exec_with_timeout` with a long budget; `logs` streams through the PR-1 channel helper.

Stack membership for the list view comes from the labels the snapshot already parses (`com.docker.compose.project` / `.service`), so the Stacks tab costs zero extra spawns; per-stack container state comes from the same snapshot.

### 6.6 Templates

Eight static, offline templates shipped as JSON in the repo: postgres, redis, mysql, mariadb, mongo, nginx, wordpress, rabbitmq. Each pins a major image tag, declares a named volume, sets a healthcheck and an env default, and carries a `# source` comment. No remote fetch — a networked catalogue would need its own trust story, cache and offline behaviour for a marginal win.

## 7. PR-3 engine configuration

### 7.1 D1 — how privileged writes happen (the one decision to confirm)

The brief asked for a password prompt like Quick Actions uses (`actions.rs`: `echo 'pw' | sudo -S bash -c '...'`). Two problems with reusing that here:

- It is a **shell string**, which contradicts constraint 3 of the Docker module. Piping a password through a shell line means the password is in the command line of the parent process (visible to `ps` inside the distro) and the payload is subject to quoting bugs.
- It buys **nothing** in WSL: `wsl -d X -u root` is available to exactly the same set of users, needs no secret, and the app already relies on it for `/etc/wsl.conf`.

Proposed design, which keeps the user's intent (the app can do privileged writes) without the secret handling:

- Primary path: `exec_program_with_stdin(..., as_root: true)` — `wsl -d X -u root --exec tee -- /etc/docker/daemon.json`. No password, no shell, nothing stored.
- Fallback path (opt-in, later): if `-u root` fails with a recognised error (a hardened distro where root is disabled, or a policy-managed WSL), offer "run this yourself" with the command shown and an *Open terminal in <distro>* button, exactly like the not-installed guidance. This is the honest answer for the rare case; a password prompt would still be a `sudo -S` string and would need a real threat-model pass before it exists.

If you want the password dialog regardless, it goes in as its own PR with: `sudo -S` fed **through stdin** (never argv), `[sudo] password` lines already filtered out of results (that filter exists in `actions.rs`), a "clear form on close" requirement, and updated Help → Docker text, which today says the app never handles a password.

### 7.2 daemon.json editing

- Read: `cat -- /etc/docker/daemon.json` (root fallback), tolerate a missing file (means `{}`).
- The editor is a JSON textarea with a **known-key suggestion list** rather than a fixed form, because a form cannot cover what dockerd accepts and users of these panels want the raw file. Keys we surface as cards with plain-language hints: `registry-mirrors`, `insecure-registries`, `log-driver`, `log-opts` (`max-size`, `max-file`), `live-restore`, `bip`, `default-address-pools`, `data-root`.
- Save: `serde_json::from_str` must parse; unknown keys are allowed with a warning; then `tee` as root; the file is validated *before* writing by round-tripping through a temp path (`tee /etc/docker/daemon.json.wsl-ui-tmp`) then `mv` — a failed `mv` leaves the original intact.
- **Apply requires restarting dockerd, which stops every container in that distribution.** So: Save and Apply are two separate buttons. Apply shows the running containers that will stop (from the snapshot), requires typing the distro name, and runs `systemctl restart docker` as root with `service docker restart` fallback. No auto-restart after save.
- `data-root` edits get an extra warning block (moving an existing image store is not a rename; the panel states that changing it makes existing images/volumes invisible until reverted or migrated).

### 7.3 Registry login

`docker login [--username <u>] <registry>` with the secret delivered on stdin (`--password-stdin`), so it never appears in argv or in logs. The frontend keeps the password in component state only, the field is `type=password`, the value is never echoed back in any error, and no copy of it is written to the store. The engine writes to `~/.docker/config.json` (or a configured credential helper); the app neither reads nor displays it. This is the one place a secret transits the app, so it stays behind an explicit "Registry access" action rather than a general credential store — the app does not persist it, so a later `docker pull` from the app may still need login. That trade-off is stated in the UI.

## 8. Cross-cutting details

- **Timeouts:** create/update/rename/network/volume use the default; `pull`, `compose up`, `prune -a` use a long budget (`exec_with_timeout`), and a stream is killed on idle rather than by a fixed cap.
- **Cancel and teardown:** every new stream reuses the session/generation/`StartGuard` protocol, and `stop_all_streams()` (currently `stop_all_stats_streams`) is what the window-close handler calls.
- **Distro lifecycle safety:** no new command may start a stopped distro implicitly; all of them call `ensure_distro_running` first, like the snapshot does.
- **Error surface:** all builders return the existing `DockerError{kind,message}` so the classified panels and i18n `errorKind.*` labels keep working; new kinds only if a message truly needs new guidance (probably `composeMissing`, `engineRestartRequired`).
- **Read-only mode:** if the engine answers but the user lacks socket write permission, the write commands fail with `permissionDenied` — the existing panel then offers the `usermod` commands, so no new UI is required.

## 9. i18n

- New keys go under existing `docker.json` namespaces (`action.*`, `create.*`, `compose.*`, `engineConfig.*`, `hint.*`, `errorKind.*`), added to **all 15 locales** in the same PR.
- New test `src/i18n/i18nParity.test.ts`: for every namespace and locale, the flattened key set must equal `en`'s (with `{{var}}` placeholder names compared too). This replaces "remember to update 15 files" with a failing test, and it also protects PR #6's existing files.
- Shell command blocks (`dockerSetup.ts`, compose templates) stay untranslated: they are commands, not prose, matching how Help → Docker already renders them.

## 10. Testing plan

- **Rust unit tests (the load-bearing ones):** `build_create_args` for every field combination, option-injection rejection for each field type, mount/path rules, argv bound enforcement, `docker update` minimal-diff behaviour, compose detection parsing, `system df` table parsing, daemon.json validation and temp-file-then-move ordering, pull-progress line parsing, compose argv helper (v1 vs v2).
- **Executor tests:** stdin write + EOF + timeout kill, using the existing `mock.rs`.
- **vitest:** store actions keep the distro/owner guards under the new commands; form validation; pull progress reducer; Stacks tab label grouping; the i18n parity test.
- **Shell shim:** extend the snapshot-script tests for the `@@COMPOSE` section.
- **Manual / e2e:** extend `docs/TEST-ACCEPTANCE-CHECKLIST.md` with create → verify → edit limits → rename → console → delete; compose up/down with the postgres template; daemon.json mirror change → apply → engine comes back. These need a debug Tauri build and a real distro with Docker (see CLAUDE.md), so they stay on the manual list rather than the CI suite.

## 11. Risks

| Risk | Mitigation |
| --- | --- |
| A malformed mount or a `/mnt/c` path that does not exist in the distro produces a confusing `docker run` failure | preview command shown before submit; bind-source warning; the CLI's own error is surfaced verbatim through `classify_failure` |
| Restarting dockerd stops the user's work | Save ≠ Apply; typed confirmation listing affected running containers |
| `docker compose` absent or v1 vs v2 differences | detect once per snapshot; single argv helper; explicit install guidance panel |
| Too many env/port values hitting `ARG_MAX` | hard bounds in the builder + a specific `InvalidArgument` message |
| A long pull looks like a hang | progress stream with per-layer lines and an elapsed timer; cancellable |
| Registry secret leakage | stdin only, never argv, never stored, never echoed in errors |
| Scope creep into a Docker Desktop clone | phases are capped by this document; anything not listed is explicitly a non-goal |

## 12. Open questions

1. **D1** — privileged writes via `-u root`, or keep the password prompt? (recommendation in §7.1)
2. Compose: is `$HOME/.wsl-ui/compose/` acceptable as the only v1 location, or must users pick their own path immediately?
3. Templates: 8 static ones, or a larger curated set (more i18n and review surface for the YAML text)?
4. Do you want container *logs* to gain follow/streaming (it currently tails on open) in PR-1, or leave it as-is?
