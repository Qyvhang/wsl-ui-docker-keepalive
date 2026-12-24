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
import { Checkbox, Input, Select } from "./ui/Input";
import { LoadingSpinner } from "./ui/States";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  appendList,
  parseDaemonConfig,
  serializeDaemonConfig,
} from "./daemonFields";
import { CloseIcon, RefreshIcon, TrashIcon, WarningIcon } from "./icons";

/** One editable list inside daemon.json, with add/remove per entry. */
function StringListField({
  name,
  label,
  values,
  placeholder,
  onChange,
  addLabel,
  removeLabel,
  disabled,
}: {
  name: string;
  label: string;
  values: string[];
  placeholder: string;
  onChange: (next: string[]) => void;
  addLabel: string;
  removeLabel: string;
  disabled: boolean;
}) {
  const [draft, setDraft] = useState("");
  return (
    <div className="space-y-1.5" data-testid={`docker-daemon-list-${name}`}>
      <p className="text-[11px] font-mono uppercase tracking-wider text-theme-text-muted">{label}</p>
      {values.map((value, index) => (
        <div key={`${value}-${index}`} className="flex items-center gap-2">
          <Input
            size="sm"
            className="flex-1"
            value={value}
            disabled={disabled}
            onChange={(event) =>
              onChange(values.map((item, i) => (i === index ? event.target.value : item)))
            }
          />
          <IconButton
            icon={<TrashIcon size="sm" />}
            label={removeLabel}
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => onChange(values.filter((_, i) => i !== index))}
          />
        </div>
      ))}
      <div className="flex items-center gap-2">
        <Input
          size="sm"
          className="flex-1"
          value={draft}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled || !draft.trim()}
          onClick={() => {
            onChange(appendList(values, draft));
            setDraft("");
          }}
        >
          {addLabel}
        </Button>
      </div>
    </div>
  );
}

/**
 * daemon.json editor. The form is the default because the raw textarea made a
 * ordinary edit dangerous: applying a preset re-serialised the whole file and
 * overwrote working values with placeholders. Anything the form does not model is
 * preserved verbatim by `serializeDaemonConfig` and stays editable in the JSON view.
 */
function EngineConfigEditor({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation("docker");
  const [mode, setMode] = useState<"form" | "json">("form");
  const [model, setModel] = useState(() => parseDaemonConfig(value));
  const [text, setText] = useState(value);
  const [notice, setNotice] = useState<string | null>(null);

  // An external change (a reload, or the distro switch that re-keys this panel) wins
  // over local state; changes this component made itself are already in sync.
  useEffect(() => {
    if (value === text) return;
    setText(value);
    const parsed = parseDaemonConfig(value);
    setModel(parsed);
    if (parsed.error) setMode("json");
  }, [value, text]);

  const commit = (next: typeof model) => {
    setModel(next);
    const serialized = serializeDaemonConfig(next);
    setText(serialized);
    setNotice(null);
    onChange(serialized);
  };

  const patch = (fields: Partial<typeof model.fields>) =>
    commit({ ...model, fields: { ...model.fields, ...fields } });

  const otherKeys = [...Object.keys(model.other), ...model.preserved].filter(
    (key) => !model.knownPresent.includes(key) || model.preserved.includes(key),
  );

  if (model.error) {
    return (
      <div className="space-y-2">
        <p className="rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-3 py-2 text-xs text-theme-text-secondary">
          {t("engineConfig.invalidJson")}
        </p>
        <textarea
          className="min-h-[30vh] w-full resize-y rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] leading-relaxed text-theme-text-secondary focus:outline-none focus:border-theme-border-accent"
          spellCheck={false}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          data-testid="docker-engine-config-editor"
        />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1">
        {(["form", "json"] as const).map((option) => (
          <button
            key={option}
            type="button"
            onClick={() => {
              setMode(option);
              setNotice(null);
            }}
            className={`rounded-md px-2.5 py-1 text-xs ${
              mode === option
                ? "bg-theme-bg-tertiary text-theme-text-primary"
                : "text-theme-text-muted hover:text-theme-text-secondary"
            }`}
            data-testid={`docker-engine-mode-${option}`}
          >
            {t(`engineConfig.mode.${option}`)}
          </button>
        ))}
        {otherKeys.length > 0 && (
          <span className="ml-auto text-[11px] text-theme-text-muted">
            {t("engineConfig.otherKeys", { count: otherKeys.length, keys: otherKeys.join(", ") })}
          </span>
        )}
      </div>

      {notice && (
        <p className="text-[11px] text-theme-text-muted" role="status" data-testid="docker-engine-preset-notice">
          {notice}
        </p>
      )}

      {mode === "json" ? (
        <textarea
          className="min-h-[30vh] w-full resize-y rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] leading-relaxed text-theme-text-secondary focus:outline-none focus:border-theme-border-accent"
          spellCheck={false}
          value={text}
          disabled={disabled}
          onChange={(event) => {
            setText(event.target.value);
            onChange(event.target.value);
          }}
          data-testid="docker-engine-config-editor"
        />
      ) : (
        <div className="space-y-4">
          <StringListField
            name="mirrors"
            label={t("engineConfig.field.mirrors")}

            values={model.fields.registryMirrors}
            placeholder="https://…"
            disabled={disabled}
            addLabel={t("engineConfig.addEntry")}
            removeLabel={t("create.removeRow")}
            onChange={(registryMirrors) => patch({ registryMirrors })}
          />
          <StringListField
            name="insecure"
            label={t("engineConfig.field.insecure")}

            values={model.fields.insecureRegistries}
            placeholder="registry:5000"
            disabled={disabled}
            addLabel={t("engineConfig.addEntry")}
            removeLabel={t("create.removeRow")}
            onChange={(insecureRegistries) => patch({ insecureRegistries })}
          />
          <StringListField
            name="dns"
            label={t("engineConfig.field.dns")}

            values={model.fields.dns}
            placeholder="223.5.5.5"
            disabled={disabled}
            addLabel={t("engineConfig.addEntry")}
            removeLabel={t("create.removeRow")}
            onChange={(dns) => patch({ dns })}
          />
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              size="sm"
              label={t("engineConfig.field.logDriver")}
              value={model.fields.logDriver}
              disabled={disabled}
              placeholder="json-file"
              onChange={(event) => patch({ logDriver: event.target.value })}
            />
            <Select
              size="sm"
              label={t("engineConfig.field.liveRestore")}
              value={model.fields.liveRestore}
              disabled={disabled}
              onChange={(event) =>
                patch({ liveRestore: event.target.value as "unset" | "on" | "off" })
              }
              options={[
                { value: "unset", label: t("engineConfig.option.unset") },
                { value: "on", label: t("engineConfig.option.on") },
                { value: "off", label: t("engineConfig.option.off") },
              ]}
            />
            <Input
              size="sm"
              label={t("engineConfig.field.logMaxSize")}
              value={model.fields.logMaxSize}
              disabled={disabled}
              placeholder="10m"
              onChange={(event) => patch({ logMaxSize: event.target.value })}
            />
            <Input
              size="sm"
              label={t("engineConfig.field.logMaxFile")}
              value={model.fields.logMaxFile}
              disabled={disabled}
              placeholder="3"
              onChange={(event) => patch({ logMaxFile: event.target.value })}
            />
            <Input
              size="sm"
              className="sm:col-span-2"
              label={t("engineConfig.field.dataRoot")}
              value={model.fields.dataRoot}
              disabled={disabled}
              placeholder="/var/lib/docker"
              onChange={(event) => patch({ dataRoot: event.target.value })}
            />
          </div>
        </div>
      )}
    </div>
  );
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
            <EngineConfigEditor
              value={config}
              disabled={saving || busy}
              onChange={(next) => {
                setConfig(next);
                setSaved(false);
              }}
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
