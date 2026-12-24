import { describe, expect, it } from "vitest";
import {
  addService,
  formatPort,
  formatVolume,
  parseCompose,
  parsePort,
  parseVolume,
  removeService,
  setProjectName,
  setProjectResource,
  setServiceEnvironment,
  setServiceField,
  setServiceNetworks,
  setServicePorts,
  setServiceVolumes,
} from "./composeModel";

const STACK = `# my site, keep this comment
name: blog

services:
  web:
    image: nginx:1.27   # pinned on purpose
    restart: unless-stopped
    ports:
      - "127.0.0.1:8080:80"
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:16
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: change-me
    volumes:
      - db_data:/var/lib/postgresql/data
    deploy:
      replicas: 2

volumes:
  db_data:
`;

describe("parseCompose", () => {
  it("reads the modelled fields of every service", () => {
    const model = parseCompose(STACK);
    expect(model.error).toBeNull();
    expect(model.projectName).toBe("blog");
    expect(model.services.map((service) => service.name)).toEqual(["web", "db"]);
    const [web, db] = model.services;
    expect(web.image).toBe("nginx:1.27");
    expect(web.restart).toBe("unless-stopped");
    expect(web.ports).toEqual([{ hostIp: "127.0.0.1", host: "8080", container: "80", protocol: "tcp" }]);
    expect(db.environment).toEqual([
      { key: "POSTGRES_USER", value: "app" },
      { key: "POSTGRES_PASSWORD", value: "change-me" },
    ]);
    expect(db.volumes).toEqual([{ source: "db_data", target: "/var/lib/postgresql/data", readOnly: false }]);
    expect(model.volumeNames).toEqual(["db_data"]);
  });

  it("lists the keys it cannot edit instead of pretending they are gone", () => {
    const model = parseCompose(STACK);
    expect(model.services[0].unmodelled).toEqual(["depends_on"]);
    expect(model.services[1].unmodelled).toEqual(["deploy"]);
  });

  it("treats an empty file as nothing to model, not as broken YAML", () => {
    expect(parseCompose("").empty).toBe(true);
    expect(parseCompose("   \n").error).toBeNull();
  });

  it("refuses to model a file it cannot write back", () => {
    expect(parseCompose("services:\n  web:\n   image: [oops\n").error).toBe("invalidYaml");
    expect(parseCompose("- just\n- a\n- list\n").error).toBe("notAMapping");
  });
});

describe("port and volume syntax", () => {
  it("reads every short port form docker compose accepts", () => {
    expect(parsePort("5432")).toEqual({ hostIp: "", host: "", container: "5432", protocol: "tcp" });
    expect(parsePort("5432:5432")).toEqual({ hostIp: "", host: "5432", container: "5432", protocol: "tcp" });
    expect(parsePort("127.0.0.1:5432:5432/udp")).toEqual({
      hostIp: "127.0.0.1",
      host: "5432",
      container: "5432",
      protocol: "udp",
    });
  });

  it("reads the long mapping form too", () => {
    expect(parsePort({ target: 80, published: "8080", host_ip: "127.0.0.1", protocol: "udp" })).toEqual({
      hostIp: "127.0.0.1",
      host: "8080",
      container: "80",
      protocol: "udp",
    });
    expect(parsePort({ target: 80 })).toEqual({ hostIp: "", host: "", container: "80", protocol: "tcp" });
  });

  it("writes a loopback mapping back the way a person would type it", () => {
    expect(formatPort({ hostIp: "127.0.0.1", host: "8080", container: "80", protocol: "tcp" })).toBe(
      "127.0.0.1:8080:80",
    );
    expect(formatPort({ hostIp: "", host: "", container: "5432", protocol: "udp" })).toBe("5432/udp");
  });

  it("keeps a drive letter out of a Windows bind source", () => {
    expect(parseVolume("C:\\data:/data:ro")).toEqual({ source: "C:\\data", target: "/data", readOnly: true });
    expect(parseVolume("db_data:/var/lib/mysql")).toEqual({
      source: "db_data",
      target: "/var/lib/mysql",
      readOnly: false,
    });
    expect(parseVolume("/data")).toEqual({ source: "", target: "/data", readOnly: false });
    expect(formatVolume({ source: "cache", target: "/tmp/cache", readOnly: true })).toBe("cache:/tmp/cache:ro");
  });
});

describe("mutations", () => {
  it("changes one field and leaves the rest of the file alone", () => {
    const next = setServiceField(STACK, "web", "image", "nginx:1.29");
    expect(next).toContain("image: nginx:1.29");
    // The comment, the other service, the project name and the quoting all survive:
    // nothing outside the edited node was re-rendered.
    expect(next).toContain("# my site, keep this comment");
    expect(next).toContain("# pinned on purpose");
    expect(next).toContain("depends_on:");
    expect(next).toContain("      replicas: 2");
    expect(next).toContain('      - "127.0.0.1:8080:80"');
    expect(next).toContain("name: blog");
    expect(next).toContain("  db_data:");
  });

  it("drops the key when a field is cleared", () => {
    const next = setServiceField(STACK, "web", "restart", "");
    expect(next).not.toContain("restart:");
    // An empty `restart:` line is not valid compose input.
    expect(next).not.toMatch(/restart:\s*$/m);
  });

  it("rewrites the ports list in block style", () => {
    const next = setServicePorts(STACK, "web", [
      { hostIp: "127.0.0.1", host: "8080", container: "80", protocol: "tcp" },
      { hostIp: "", host: "9000", container: "9000", protocol: "udp" },
    ]);
    expect(parseCompose(next).services[0].ports).toEqual([
      { hostIp: "127.0.0.1", host: "8080", container: "80", protocol: "tcp" },
      { hostIp: "", host: "9000", container: "9000", protocol: "udp" },
    ]);
    expect(next).toMatch(/ports:\n\s+- 127\.0\.0\.1:8080:80/);
  });

  it("keeps the environment spelling the file already used", () => {
    const mapStyle = setServiceEnvironment(STACK, "db", [{ key: "POSTGRES_DB", value: "app" }], "map");
    expect(mapStyle).toMatch(/environment:\n\s+POSTGRES_DB: app/);
    expect(mapStyle).not.toContain("POSTGRES_DB=app");

    const listSource = "services:\n  api:\n    environment:\n      - A=1\n";
    const listStyle = setServiceEnvironment(listSource, "api", [{ key: "A", value: "2" }], "list");
    expect(listStyle).toContain("- A=2");
    expect(listStyle).not.toMatch(/A:\s*2/);
  });

  it("ignores blank rows rather than writing an empty entry", () => {
    const next = setServiceVolumes(STACK, "db", [
      { source: "", target: "", readOnly: false },
      { source: "backups", target: "/backups", readOnly: true },
    ]);
    expect(parseCompose(next).services[1].volumes).toEqual([
      { source: "backups", target: "/backups", readOnly: true },
    ]);
    expect(next).not.toMatch(/volumes:\s*\[\]/);
  });

  it("adds a service to a file and to an empty one", () => {
    const next = addService(STACK, "cache", "redis:7");
    expect(parseCompose(next).services.map((service) => service.name)).toEqual(["web", "db", "cache"]);
    expect(next).toContain("# my site, keep this comment");
    const fromNothing = addService("", "api", "node:22");
    expect(parseCompose(fromNothing).services[0].image).toBe("node:22");
  });

  it("removes a service and does not leave an empty services: key", () => {
    const only = "services:\n  web:\n    image: nginx\n";
    expect(removeService(only, "web")).not.toContain("services:");
    expect(parseCompose(removeService(STACK, "web")).services.map((s) => s.name)).toEqual(["db"]);
  });

  it("sets networks, the project name and top-level resources", () => {
    const withNets = setServiceNetworks(STACK, "web", ["frontend"]);
    expect(parseCompose(withNets).services[0].networks).toEqual(["frontend"]);
    expect(parseCompose(setProjectName(STACK, "")).projectName).toBe("");
    const withNetwork = setProjectResource(STACK, "network", "frontend", true);
    expect(parseCompose(withNetwork).networkNames).toEqual(["frontend"]);
    expect(setProjectResource(withNetwork, "network", "frontend", false)).not.toContain("networks:");
  });

  it("keeps a section the user left empty on purpose", () => {
    const source = "services:\n  web:\n    image: nginx\nnetworks:\n  # add later\n";
    expect(setProjectResource(source, "network", "unused", false)).toContain("# add later");
  });

  it("writes into a section the file only named", () => {
    // `web:` with nothing under it parses as a null scalar, which yaml refuses to
    // take a key — the form must create the mapping instead of throwing.
    const next = setServiceField("services:\n  web:\n", "web", "image", "nginx:1.27");
    expect(parseCompose(next).services[0].image).toBe("nginx:1.27");
    const withVolume = setProjectResource(
      "services:\n  web:\n    image: nginx\nvolumes:\n",
      "volume",
      "cache",
      true,
    );
    expect(parseCompose(withVolume).volumeNames).toEqual(["cache"]);
  });

  it("leaves a file that stopped parsing exactly as it is", () => {
    const broken = "services:\n  web: [oops\n";
    expect(setServiceField(broken, "web", "image", "nginx")).toBe(broken);
    expect(addService(broken, "web", "nginx")).toBe(broken);
  });

  it("is idempotent: re-reading a written value changes nothing further", () => {
    const once = setServiceField(STACK, "web", "image", "nginx:1.29");
    expect(setServiceField(once, "web", "image", "nginx:1.29")).toBe(once);
  });
});
