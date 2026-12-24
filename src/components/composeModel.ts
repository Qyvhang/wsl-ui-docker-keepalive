/**
 * Structured editing of a Compose file without destroying the file.
 *
 * The stack editor used to be one textarea, so any "helpful" action had to rewrite
 * the whole document — the same failure the daemon.json form fixed. This module reads
 * through plain JS values but writes through `yaml`'s Document (CST) API, so:
 *
 *   - comments, blank lines, key order and quoting outside the section being edited
 *     survive, because those nodes are re-emitted from their original source;
 *   - only the node the user actually touched is replaced (a comment written *inside*
 *     one service's ports list is the one thing that goes with it);
 *   - keys the form does not model (`build`, `deploy`, `depends_on`, `healthcheck`,
 *     …) are reported to the UI as YAML-only instead of being dropped on save.
 *
 * Every mutation re-parses from the text and returns new text. The document never
 * lives in React state, so the textarea and the form are two views of one source of
 * truth and no stale parse can be written back — which is the shape of the bug that
 * let the engine panel save one distribution's file onto another.
 */
import { Document, isMap, isScalar, isSeq, parseDocument } from "yaml";

export interface PortRow {
  hostIp: string;
  host: string;
  container: string;
  protocol: string;
}

export interface VolumeRow {
  source: string;
  target: string;
  readOnly: boolean;
}

export interface EnvRow {
  key: string;
  value: string;
}

export type EnvStyle = "map" | "list";

export interface ComposeServiceView {
  name: string;
  image: string;
  restart: string;
  command: string;
  networks: string[];
  ports: PortRow[];
  volumes: VolumeRow[];
  environment: EnvRow[];
  /** Which spelling the file uses for `environment`, so saving keeps it. */
  envStyle: EnvStyle;
  /** Keys on this service the form cannot edit; they are preserved, only listed. */
  unmodelled: string[];
  /**
   * Modelled keys whose value is not something the form can show or write back —
   * `image: !override [...]`, `ports: 80`. The input is disabled for these instead of
   * offering to replace a value the user can see nowhere.
   */
  conflicts: string[];
}

export interface ComposeModel {
  /** "invalidYaml" | "notAMapping": the form stands down, the editor takes over. */
  error: string | null;
  projectName: string;
  services: ComposeServiceView[];
  volumeNames: string[];
  networkNames: string[];
  unmodelled: string[];
  /** True when the file has nothing in it yet. */
  empty: boolean;
}

const MODELLED_SERVICE_KEYS = new Set([
  "image",
  "restart",
  "command",
  "ports",
  "volumes",
  "environment",
  "networks",
]);
const MODELLED_TOP_KEYS = new Set(["name", "services", "volumes", "networks"]);
/** Trailing tokens docker compose accepts in the short volume syntax. */
const VOLUME_MODES = new Set(["ro", "rw", "bind", "rbind", "lo", "z", "Z"]);

type Json = Record<string, unknown>;

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function keysOf(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.keys(value as Json);
}

function isScalarValue(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function isScalarList(value: unknown): boolean {
  return Array.isArray(value) && value.every(isScalarValue);
}

/** Anything shaped like a list of entries, as opposed to a mapping or a bare scalar. */
function isListLike(value: unknown): boolean {
  return Array.isArray(value);
}

function isPlainMap(value: unknown): value is Json {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asRows<T>(value: unknown, parse: (item: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  return value.map(parse).filter((row): row is T => row !== null);
}

/**
 * Parse a Compose file for the form. On a file the form may not safely write back the
 * model carries an `error` instead of a partial read: editing a half-parsed document
 * through a form rewrites the file from only what was understood.
 */
export function parseCompose(text: string): ComposeModel {
  const blank: ComposeModel = {
    error: null,
    projectName: "",
    services: [],
    volumeNames: [],
    networkNames: [],
    unmodelled: [],
    empty: true,
  };
  if (!text.trim()) return blank;
  let data: unknown;
  try {
    const doc = parseDocument(text, { uniqueKeys: false });
    if (doc.errors.length) return { ...blank, error: "invalidYaml", empty: false };
    data = doc.toJS();
  } catch {
    return { ...blank, error: "invalidYaml", empty: false };
  }
  if (data === null || data === undefined) return { ...blank, empty: false };
  if (typeof data !== "object" || Array.isArray(data)) {
    return { ...blank, error: "notAMapping", empty: false };
  }
  const root = data as Json;
  const services = (root.services ?? {}) as Json;
  return {
    error: null,
    projectName: asString(root.name),
    services: keysOf(root.services).map((name) =>
      parseService(name, (services[name] ?? {}) as Json),
    ),
    volumeNames: keysOf(root.volumes),
    networkNames: keysOf(root.networks),
    unmodelled: keysOf(root).filter((key) => !MODELLED_TOP_KEYS.has(key)),
    empty: false,
  };
}

function parseService(name: string, entry: unknown): ComposeServiceView {
  // `web: nginx` is not a service definition. Show the card locked rather than
  // rewriting a value the form has nowhere to display.
  if (!isPlainMap(entry)) {
    return {
      name,
      image: "",
      restart: "",
      command: "",
      networks: [],
      ports: [],
      volumes: [],
      environment: [],
      envStyle: "map",
      unmodelled: [],
      conflicts: ["service"],
    };
  }
  const service = entry as Json;
  const rawNetworks = service.networks;
  const networks = Array.isArray(rawNetworks)
    ? rawNetworks.map((item) =>
        item && typeof item === "object" ? Object.keys(item)[0] ?? "" : asString(item),
      )
    : keysOf(rawNetworks);
  const environment = service.environment;
  const envStyle: EnvStyle = Array.isArray(environment) ? "list" : "map";
  const envRows: EnvRow[] = Array.isArray(environment)
    ? (environment as unknown[]).map((item) => {
        const raw = asString(item);
        const index = raw.indexOf("=");
        return index === -1
          ? { key: raw, value: "" }
          : { key: raw.slice(0, index), value: raw.slice(index + 1) };
      })
    : keysOf(environment).map((key) => ({ key, value: asString((environment as Json)[key]) }));
  const command = Array.isArray(service.command)
    ? service.command.map(asString).join(" ")
    : asString(service.command);
  const conflicts: string[] = [];
  // A modelled key in a shape the input cannot represent stays in the file and is
  // reported, rather than being shown as empty and overwritten with something else.
  for (const key of ["image", "restart"] as const) {
    if (key in service && !isScalarValue(service[key])) conflicts.push(key);
  }
  if ("command" in service && !(isScalarValue(service.command) || isScalarList(service.command))) {
    conflicts.push("command");
  }
  if ("ports" in service && !isListLike(service.ports)) conflicts.push("ports");
  if ("volumes" in service && !isListLike(service.volumes)) conflicts.push("volumes");
  if ("environment" in service && !isListLike(service.environment) && !isPlainMap(service.environment)) {
    conflicts.push("environment");
  }
  if ("networks" in service && !isListLike(service.networks) && !isPlainMap(service.networks)) {
    conflicts.push("networks");
  }
  return {
    name,
    image: asString(service.image),
    restart: asString(service.restart),
    command,
    networks: networks.filter(Boolean),
    ports: asRows(service.ports, parsePort),
    volumes: asRows(service.volumes, parseVolume),
    environment: envRows.filter((row) => row.key !== ""),
    envStyle,
    unmodelled: keysOf(service).filter((key) => !MODELLED_SERVICE_KEYS.has(key)),
    conflicts,
  };
}

/** `5432`, `5432:5432`, `127.0.0.1:5432:5432/udp`, or the long mapping form. */
export function parsePort(item: unknown): PortRow | null {
  if (item && typeof item === "object") {
    const map = item as Json;
    const container = asString(map.target);
    if (!container) return null;
    return {
      hostIp: asString(map.host_ip),
      host: asString(map.published),
      container,
      protocol: asString(map.protocol) || "tcp",
    };
  }
  const raw = asString(item).trim();
  if (!raw) return null;
  let rest = raw;
  let protocol = "tcp";
  const slash = rest.lastIndexOf("/");
  if (slash !== -1) {
    protocol = rest.slice(slash + 1);
    rest = rest.slice(0, slash);
  }
  const parts = rest.split(":");
  if (parts.length === 1) return { hostIp: "", host: "", container: parts[0], protocol };
  if (parts.length === 2) return { hostIp: "", host: parts[0], container: parts[1], protocol };
  return {
    hostIp: parts.slice(0, -2).join(":"),
    host: parts[parts.length - 2],
    container: parts[parts.length - 1],
    protocol,
  };
}

export function formatPort(row: PortRow): string {
  const protocol = row.protocol && row.protocol !== "tcp" ? `/${row.protocol}` : "";
  const body = [row.hostIp, row.host, row.container].filter((part) => part !== "").join(":");
  return `${body}${protocol}`;
}

/** `data:/var/lib/db:ro`, `./local:/in/container`, and the long mapping form. */
export function parseVolume(item: unknown): VolumeRow | null {
  if (item && typeof item === "object") {
    const map = item as Json;
    const target = asString(map.target);
    if (!target) return null;
    return { source: asString(map.source), target, readOnly: map.read_only === true };
  }
  const raw = asString(item).trim();
  if (!raw) return null;
  const parts = raw.split(":");
  const last = parts[parts.length - 1];
  const hasMode = parts.length > 1 && VOLUME_MODES.has(last);
  const body = hasMode ? parts.slice(0, -1) : parts;
  const readOnly = hasMode && last === "ro";
  if (body.length === 1) return { source: "", target: body[0], readOnly };
  // A Windows path carries a drive letter: `C:\data:/data` must not read `C` as a source.
  const isDrive = body.length > 2 && /^[a-zA-Z]$/.test(body[0]);
  return isDrive
    ? { source: `${body[0]}:${body[1]}`, target: body.slice(2).join(":"), readOnly }
    : { source: body[0], target: body.slice(1).join(":"), readOnly };
}

export function formatVolume(row: VolumeRow): string {
  return `${row.source}:${row.target}${row.readOnly ? ":ro" : ""}`;
}

/**
 * Parse the current text, mutate one node, return the text. A file that no longer
 * parses is returned untouched — the form is disabled on invalid input, so arriving
 * here means the text changed underneath us and guessing would lose more than waiting.
 */
function edit(text: string, apply: (doc: Document) => void): string {
  let doc: Document;
  try {
    doc = parseDocument(text, { uniqueKeys: false });
    if (doc.errors.length) return text;
  } catch {
    return text;
  }
  if (!doc.contents) doc.contents = doc.createNode({});
  try {
    apply(doc);
  } catch {
    // A file whose shape defeats the navigators above (a mapping written as a list,
    // say) is returned untouched. Losing the edit is recoverable; losing the file is not.
    return text;
  }
  return String(doc);
}

/** Block style, so what the form writes still reads like a hand-written compose file. */
function block(doc: Document, value: unknown): unknown {
  const node = doc.createNode(value) as { flow?: boolean };
  node.flow = false;
  return node;
}

/**
 * Removing the last entry of a mapping leaves an empty node behind, which yaml writes as
 * `networks: {}`. The file should read as if the section was never there.
 */
function pruneEmptyMap(doc: Document, key: string): void {
  const node = doc.get(key, true);
  if (!isMap(node) || node.items.length) return;
  // A section the user left empty on purpose, with a note in it, stays.
  if (node.comment || node.commentBefore) return;
  doc.delete(key);
}

type Path = (string | number)[];

function at(doc: Document, path: Path): unknown {
  return path.length ? doc.getIn(path) : doc.contents;
}

/**
 * A section the file declares by name only — `networks:` with nothing under it — parses
 * as a null scalar, and yaml throws when asked to add a key to it. Writing creates the
 * mapping; a path that holds something else (a list, a string) is left alone rather
 * than overwritten.
 */
function writeIn(doc: Document, path: Path, value: unknown): void {
  const parent = path.slice(0, -1);
  const holder = at(doc, parent);
  if (isMap(holder)) {
    doc.setIn(path, value);
    return;
  }
  if (holder === undefined || holder === null || (isScalar(holder) && holder.value === null)) {
    if (!parent.length) doc.contents = doc.createNode({});
    else doc.setIn(parent, doc.createNode({}));
    doc.setIn(path, value);
  }
}

function deleteAtPath(doc: Document, path: Path): void {
  const holder = at(doc, path.slice(0, -1));
  if (isMap(holder) || isSeq(holder)) doc.deleteIn(path);
}

/** Empty values delete the key: `image:` with no value is not valid for compose. */
export function setServiceField(
  text: string,
  service: string,
  field: "image" | "restart" | "command",
  value: string,
): string {
  return edit(text, (doc) => {
    if (value.trim()) writeIn(doc, ["services", service, field], value);
    else deleteAtPath(doc, ["services", service, field]);
  });
}

export function setServicePorts(text: string, service: string, rows: PortRow[]): string {
  return edit(text, (doc) => {
    const useful = rows.filter((row) => row.container.trim() !== "");
    if (!useful.length) deleteAtPath(doc, ["services", service, "ports"]);
    else writeIn(doc, ["services", service, "ports"], block(doc, useful.map(formatPort)));
  });
}

export function setServiceVolumes(text: string, service: string, rows: VolumeRow[]): string {
  return edit(text, (doc) => {
    const useful = rows.filter((row) => row.target.trim() !== "");
    if (!useful.length) deleteAtPath(doc, ["services", service, "volumes"]);
    else writeIn(doc, ["services", service, "volumes"], block(doc, useful.map(formatVolume)));
  });
}

/**
 * `environment` keeps the spelling the file already used: a `FOO: bar` map stays a map,
 * a `- FOO=bar` list stays a list. Switching style rewrites every line of a section the
 * user may not have edited.
 */
export function setServiceEnvironment(
  text: string,
  service: string,
  rows: EnvRow[],
  style: EnvStyle,
): string {
  return edit(text, (doc) => {
    const filled = rows.filter((row) => row.key.trim() !== "");
    const path = ["services", service, "environment"];
    if (!filled.length) deleteAtPath(doc, path);
    else if (style === "list") {
      writeIn(doc, path, block(doc, filled.map((row) => `${row.key}=${row.value}`)));
    } else {
      writeIn(
        doc,
        path,
        block(doc, Object.fromEntries(filled.map((row) => [row.key, row.value]))),
      );
    }
  });
}

export function setServiceNetworks(text: string, service: string, names: string[]): string {
  return edit(text, (doc) => {
    const useful = names.filter((name) => name.trim() !== "");
    const path = ["services", service, "networks"];
    if (!useful.length) deleteAtPath(doc, path);
    else writeIn(doc, path, block(doc, useful));
  });
}

/** On an empty file this creates the whole `services:` tree. */
export function addService(text: string, name: string, image: string): string {
  return edit(text, (doc) => {
    writeIn(doc, ["services", name, "image"], image || "nginx:latest");
  });
}

export function removeService(text: string, name: string): string {
  return edit(text, (doc) => {
    deleteAtPath(doc, ["services", name]);
    pruneEmptyMap(doc, "services");
  });
}

export function setProjectName(text: string, name: string): string {
  return edit(text, (doc) => {
    if (name.trim()) doc.set("name", name);
    else doc.delete("name");
  });
}

/** Declare a top-level volume or network so the dropdowns can offer it. */
export function setProjectResource(
  text: string,
  kind: "volume" | "network",
  name: string,
  present: boolean,
): string {
  return edit(text, (doc) => {
    const key = kind === "volume" ? "volumes" : "networks";
    if (present) writeIn(doc, [key, name], null);
    else deleteAtPath(doc, [key, name]);
    pruneEmptyMap(doc, key);
  });
}

/** docker compose service names: alnum first, then letters, digits, `_ . -`. */
export function isValidServiceName(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value);
}

export const emptyPortRow = (): PortRow => ({
  hostIp: "127.0.0.1",
  host: "",
  container: "",
  protocol: "tcp",
});
export const emptyVolumeRow = (): VolumeRow => ({ source: "", target: "", readOnly: false });
export const emptyEnvRow = (): EnvRow => ({ key: "", value: "" });
