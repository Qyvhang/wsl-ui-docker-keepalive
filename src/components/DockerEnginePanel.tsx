/**
 * Engine configuration tab: /etc/docker/daemon.json view + edit (root writes
 * through `wsl -u root --exec tee`, no shell), restarting the engine with a
 * typed confirmation because dockerd stops every running container, a registry
 * `docker login` whose password only travels on stdin, and the `docker system
 * df` disk view with system prune.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DockerContainer, DockerDiskUsage, DockerError } from "../types/docker";
import { dockerService, normalizeDockerError } from "../services/dockerService";
import { useDockerStore } from "../store/dockerStore";
import { useNotificationStore } from "../store/notificationStore";
import { Button, IconButton } from "./ui/Button";
import { Modal } from "./ui/Modal";
import { Checkbox, Input } from "./ui/Input";
import { LoadingSpinner } from "./ui/States";
import { ConfirmDialog } from "./ConfirmDialog";
import { CloseIcon, RefreshIcon, WarningIcon } from "./icons";

type Preset = "mirrors" | "insecure" | "log" | "liveRestore";

const PRESETS: Preset[] = ["mirrors", "insecure", "log", "liveRestore"];

export function applyDaemonPreset(content: string, preset: Preset): string {
  let value: Record<string, unknown> = {};
  const trimmed = content.trim();
  if (trimmed) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        value = parsed as Record<string, unknown>;
      } else {
        return content;
      }
    } catch {
      // Not JSON yet: leave the text alone rather than dropping what the user typed.
      return content;
    }
  }
  switch (preset) {
    case "mirrors":
      value["registry-mirrors"] = ["https://mirror.example.com"];
      break;
    case "insecure":
      value["insecure-registries"] = ["my-registry:5000"];
      break;
    case "log":
      value["log-driver"] = "json-file";
      value["log-opts"] = { "max-size": "10m", "max-file": "3" };
      break;
    case "liveRestore":
      value["live-restore"] = true;
      break;
  }
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function DockerEnginePanel({
  distro,
  containers,
  busy,
}: {
  distro: string;
  containers: DockerContainer[];
  busy: boolean;
}) {
  const { t } = useTranslation("docker");
  const [config, setConfig] = useState("");
  const [configLoading, setConfigLoading] = useState(true);
  const [configError, setConfigError] = useState<DockerError | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [applyOpen, setApplyOpen] = useState(false);
  const [applyText, setApplyText] = useState("");
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<DockerError | null>(null);

  const [registry, setRegistry] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginMessage, setLoginMessage] = useState<string | null>(null);
  const [loginError, setLoginError] = useState<DockerError | null>(null);

  const [disk, setDisk] = useState<DockerDiskUsage | null>(null);
  const [diskLoading, setDiskLoading] = useState(false);
  const [diskError, setDiskError] = useState<DockerError | null>(null);
  const [pruneAll, setPruneAll] = useState(false);
  const [pruneVolumes, setPruneVolumes] = useState(false);
  const [pruneConfirm, setPruneConfirm] = useState(false);

  const runningContainers = useMemo(
    () => containers.filter((container) => container.running),
    [containers],
  );

  /**
   * Requests belong to the distribution that started them. `distro` is a prop, so
   * switching distributions does not remount this component: without a generation
   * check, a slow read from the old distribution lands after the switch and puts
   * *its* daemon.json in the editor — where Save writes it into the new
   * distribution's `/etc/docker/daemon.json`. That is a silent wrong-file write.
   */
  const generation = useRef(0);

  const loadConfig = useCallback(async () => {
    const at = generation.current;
    setConfigLoading(true);
    setConfigError(null);
    try {
      const text = await dockerService.engineConfigGet(distro);
      if (generation.current !== at) return;
      setConfig(text.trim() ? text : "{}\n");
    } catch (raw) {
      if (generation.current !== at) return;
      setConfigError(normalizeDockerError(raw));
    } finally {
      if (generation.current === at) setConfigLoading(false);
    }
  }, [distro]);

  useEffect(() => {
    // Nothing on this panel may survive a distribution switch: not the loaded
    // file, not an error from the old engine, not the password field, and not a
    // response still in flight (which the bumped generation discards).
    generation.current += 1;
    setConfig("");
    setConfigError(null);
    setSaved(false);
    setDisk(null);
    setDiskError(null);
    setRegistry("");
    setUsername("");
    setPassword("");
    setLoginMessage(null);
    setLoginError(null);
    void loadConfig();
  }, [distro, loadConfig]);

  const loadDisk = useCallback(async () => {
    const at = generation.current;
    setDiskLoading(true);
    setDiskError(null);
    try {
      const usage = await dockerService.systemDf(distro);
      if (generation.current === at) setDisk(usage);
    } catch (raw) {
      if (generation.current === at) setDiskError(normalizeDockerError(raw));
    } finally {
      if (generation.current === at) setDiskLoading(false);
    }
  }, [distro]);

  const saveConfig = async () => {
    setSaving(true);
    setSaved(false);
    setConfigError(null);
    try {
      await dockerService.engineConfigSave(distro, config);
      setSaved(true);
    } catch (raw) {
      setConfigError(normalizeDockerError(raw));
    } finally {
      setSaving(false);
    }
  };

  const applyRestart = async () => {
    setApplying(true);
    setApplyError(null);
    try {
      await dockerService.engineRestart(distro);
      useNotificationStore.getState().addNotification({
        type: "success",
        title: t("engineConfig.restartedTitle"),
        message: t("engineConfig.restartedMessage", { distro }),
      });
      setApplyOpen(false);
      setApplyText("");
      void useDockerStore.getState().refresh();
    } catch (raw) {
      setApplyError(normalizeDockerError(raw));
    } finally {
      setApplying(false);
    }
  };

  const login = async () => {
    setLoginBusy(true);
    setLoginError(null);
    setLoginMessage(null);
    try {
      const output = await dockerService.registryLogin(distro, registry.trim(), username.trim(), password);
      setLoginMessage(output || t("engineConfig.loginOk"));
      setPassword("");
    } catch (raw) {
      setLoginError(normalizeDockerError(raw));
    } finally {
      setLoginBusy(false);
      // Never keep the secret around after the attempt.
      setPassword("");
    }
  };

  const prune = async () => {
    setDiskError(null);
    try {
      const output = await dockerService.pruneSystem(distro, pruneAll, pruneVolumes);
      useNotificationStore.getState().addNotification({
        type: "success",
        title: t("disk.pruneDone"),
        message: output.trim() || t("prune.nothing"),
      });
      await loadDisk();
      void useDockerStore.getState().refresh();
    } catch (raw) {
      setDiskError(normalizeDockerError(raw));
    }
  };

  const hasDataRoot = /"data-root"\s*:/.test(config);

  return (
    <div className="space-y-4" data-testid="docker-engine-config">
      {/* daemon.json */}
      <section className="module-card p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-theme-text-primary">{t("engineConfig.title")}</h2>
            <p className="text-[11px] text-theme-text-muted font-mono">/etc/docker/daemon.json</p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void loadConfig()}
            disabled={configLoading}
            icon={<RefreshIcon size="sm" className={configLoading ? "animate-spin" : ""} />}
          >
            {t("refresh")}
          </Button>
        </div>

        {configError && (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
            <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${configError.kind}`)}</span>
            <span className="text-theme-text-secondary break-words">{configError.message}</span>
          </div>
        )}

        {configLoading ? (
          <div className="flex items-center justify-center py-10">
            <LoadingSpinner size="md" label={t("loading")} />
          </div>
        ) : (
          <>
            <div className="flex flex-wrap gap-2">
              {PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className="rounded-md border border-theme-border-primary px-2 py-1 text-xs text-theme-text-muted hover:text-theme-text-secondary"
                  onClick={() => {
                    setConfig((current) => applyDaemonPreset(current, preset));
                    setSaved(false);
                  }}
                  data-testid={`docker-engine-preset-${preset}`}
                >
                  + {t(`engineConfig.preset.${preset}`)}
                </button>
              ))}
            </div>
            <textarea
              className="min-h-[30vh] w-full resize-y rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] leading-relaxed text-theme-text-secondary focus:outline-none focus:border-theme-border-accent"
              spellCheck={false}
              value={config}
              onChange={(event) => {
                setConfig(event.target.value);
                setSaved(false);
              }}
              data-testid="docker-engine-config-editor"
            />
            {hasDataRoot && (
              <p className="rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-3 py-2 text-xs text-theme-text-secondary">
                {t("engineConfig.dataRootWarning")}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {saved && <span className="mr-auto text-xs text-theme-status-success">{t("engineConfig.saved")}</span>}
              <Button variant="secondary" size="sm" disabled={saving || busy} onClick={() => void saveConfig()} data-testid="docker-engine-config-save">
                {saving ? t("engineConfig.saving") : t("engineConfig.save")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setApplyText("");
                  setApplyError(null);
                  setApplyOpen(true);
                }}
                data-testid="docker-engine-config-apply"
              >
                {t("engineConfig.apply")}
              </Button>
            </div>
            <p className="text-[11px] text-theme-text-muted">{t("engineConfig.applyNote")}</p>
          </>
        )}
      </section>

      {/* Registry login */}
      <section className="module-card p-4 space-y-3">
        <h2 className="text-sm font-semibold text-theme-text-primary">{t("engineConfig.loginTitle")}</h2>
        <p className="text-[11px] text-theme-text-muted">{t("engineConfig.loginNote")}</p>
        {loginError && (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
            <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${loginError.kind}`)}</span>
            <span className="text-theme-text-secondary break-words">{loginError.message}</span>
          </div>
        )}
        {loginMessage && <p className="text-xs text-theme-status-success">{loginMessage}</p>}
        <div className="grid gap-3 sm:grid-cols-3">
          <Input size="sm" label={t("engineConfig.registry")} value={registry} placeholder="registry.example.com" onChange={(event) => setRegistry(event.target.value)} data-testid="docker-login-registry" />
          <Input size="sm" label={t("engineConfig.username")} value={username} onChange={(event) => setUsername(event.target.value)} data-testid="docker-login-username" />
          <Input
            size="sm"
            type="password"
            label={t("engineConfig.password")}
            value={password}
            autoComplete="off"
            onChange={(event) => setPassword(event.target.value)}
            data-testid="docker-login-password"
          />
        </div>
        <div className="flex justify-end">
          <Button
            variant="secondary"
            size="sm"
            disabled={loginBusy || !registry.trim() || !username.trim() || !password}
            onClick={() => void login()}
            data-testid="docker-login-submit"
          >
            {loginBusy ? t("engineConfig.loggingIn") : t("engineConfig.login")}
          </Button>
        </div>
      </section>

      {/* Disk usage */}
      <section className="module-card p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-theme-text-primary">{t("disk.title")}</h2>
          <Button
            variant="ghost"
            size="sm"
            disabled={diskLoading}
            onClick={() => void loadDisk()}
            icon={<RefreshIcon size="sm" className={diskLoading ? "animate-spin" : ""} />}
            data-testid="docker-disk-refresh"
          >
            {t("disk.refresh")}
          </Button>
        </div>
        {diskError && (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
            <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${diskError.kind}`)}</span>
            <span className="text-theme-text-secondary break-words">{diskError.message}</span>
          </div>
        )}
        {diskLoading ? (
          <div className="flex items-center justify-center py-8">
            <LoadingSpinner size="md" label={t("loading")} />
          </div>
        ) : disk ? (
          <div className="space-y-2" data-testid="docker-disk-usage">
            {disk.entries.map((entry) => {
              const percent = disk.totalSize > 0 ? Math.round((entry.size / disk.totalSize) * 100) : 0;
              return (
                <div key={entry.kind} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-theme-text-secondary">{t(`disk.kind.${entry.kind}`)}</span>
                    <span className="font-mono text-theme-text-muted">
                      {formatSize(entry.size)} · {t("disk.reclaimable", { value: formatSize(entry.reclaimable) })}
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-theme-bg-tertiary">
                    <div className="h-full rounded-full bg-theme-accent-primary" style={{ width: `${percent}%` }} />
                  </div>
                </div>
              );
            })}
            <p className="pt-1 text-[11px] text-theme-text-muted">
              {t("disk.total", { size: formatSize(disk.totalSize), reclaimable: formatSize(disk.totalReclaimable) })}
            </p>
          </div>
        ) : (
          <p className="text-xs text-theme-text-muted">{t("disk.empty")}</p>
        )}
        <div className="flex flex-wrap items-center gap-4 border-t border-theme-border-primary pt-3">
          <Checkbox label={t("disk.pruneAll")} checked={pruneAll} onChange={(event) => setPruneAll(event.target.checked)} />
          <Checkbox label={t("disk.pruneVolumes")} checked={pruneVolumes} onChange={(event) => setPruneVolumes(event.target.checked)} />
          <Button
            variant="secondary"
            size="sm"
            className="ml-auto"
            disabled={busy}
            onClick={() => setPruneConfirm(true)}
            data-testid="docker-disk-prune"
          >
            {t("disk.prune")}
          </Button>
        </div>
      </section>

      {/* Apply / restart confirmation */}
      {applyOpen && (
        <Modal isOpen onClose={() => setApplyOpen(false)} size="lg" labelledBy="docker-engine-apply-title">
          <div className="p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 id="docker-engine-apply-title" className="text-sm font-semibold text-theme-text-primary">
                {t("engineConfig.applyTitle", { distro })}
              </h2>
              <IconButton icon={<CloseIcon size="sm" />} label={t("close")} variant="ghost" size="sm" onClick={() => setApplyOpen(false)} />
            </div>
            <div className="flex items-start gap-2 rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-3 py-2 text-xs text-theme-text-secondary">
              <WarningIcon size="sm" className="text-theme-status-warning shrink-0 mt-0.5" />
              <span>{t("engineConfig.applyWarning")}</span>
            </div>
            {runningContainers.length > 0 ? (
              <div className="space-y-1">
                <p className="text-xs text-theme-text-secondary">{t("engineConfig.applyContainers", { count: runningContainers.length })}</p>
                <div className="flex flex-wrap gap-1.5">
                  {runningContainers.map((container) => (
                    <span key={container.id} className="rounded border border-theme-border-secondary px-1.5 py-0.5 text-[10px] font-mono text-theme-text-muted">
                      {container.name}
                    </span>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-xs text-theme-text-muted">{t("engineConfig.applyNoContainers")}</p>
            )}
            {applyError && (
              <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
                <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${applyError.kind}`)}</span>
                <span className="text-theme-text-secondary break-words">{applyError.message}</span>
              </div>
            )}
            <Input
              size="sm"
              label={t("engineConfig.typeDistro", { distro })}
              value={applyText}
              placeholder={distro}
              onChange={(event) => setApplyText(event.target.value)}
              data-testid="docker-engine-apply-confirm-input"
            />
            <div className="flex justify-end gap-2 border-t border-theme-border-primary pt-3">
              <Button variant="ghost" size="sm" onClick={() => setApplyOpen(false)} disabled={applying}>
                {t("close")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={applying || applyText.trim() !== distro}
                onClick={() => void applyRestart()}
                data-testid="docker-engine-apply-confirm"
              >
                {applying ? t("engineConfig.restarting") : t("engineConfig.confirmApply")}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      <ConfirmDialog
        isOpen={pruneConfirm}
        title={t("disk.pruneConfirmTitle")}
        message={t("disk.pruneConfirmMessage")}
        confirmLabel={t("disk.prune")}
        danger
        onCancel={() => setPruneConfirm(false)}
        onConfirm={() => {
          setPruneConfirm(false);
          void prune();
        }}
      />
    </div>
  );
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
