import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readTokenFromStdin } from "../packages/cli/src/config.js";

vi.mock("@napi-rs/keyring", () => {
  class Entry {
    setPassword(_password: string): void {}
    getPassword(): string {
      return "";
    }
  }
  return { Entry };
});

const token = `apo_abcdef1234567890_${"A".repeat(43)}`;

describe("CLI credential input", () => {
  it("reads one bounded token from stdin without accepting surrounding output", async () => {
    await expect(readTokenFromStdin(Readable.from([`${token}\n`]))).resolves.toBe(token);
    await expect(readTokenFromStdin(Readable.from(["\n"]))).rejects.toThrow(/token/i);
    await expect(readTokenFromStdin(Readable.from([`apo_${"x".repeat(5000)}\n`]))).rejects.toThrow(/token/i);
    await expect(readTokenFromStdin(Readable.from(["apo_one\napo_two\n"]))).rejects.toThrow(/token/i);
  });
});

describe("saveConfig base URL", () => {
  let directory = "";
  const previousConfig = process.env.AGENTPOSTOFFICE_CONFIG;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "apo-config-"));
    process.env.AGENTPOSTOFFICE_CONFIG = join(directory, "config.json");
    vi.resetModules();
  });

  afterEach(async () => {
    if (previousConfig === undefined) delete process.env.AGENTPOSTOFFICE_CONFIG;
    else process.env.AGENTPOSTOFFICE_CONFIG = previousConfig;
    await rm(directory, { recursive: true, force: true });
  });

  async function save(baseUrl: string): Promise<void> {
    const { saveConfig } = await import("../packages/cli/src/config.js");
    await saveConfig(baseUrl, token);
  }

  it("stores an https base URL", async () => {
    await save("https://inbox.example");
    const saved = JSON.parse(await readFile(process.env.AGENTPOSTOFFICE_CONFIG!, "utf8")) as { baseUrl: string };
    expect(saved.baseUrl).toBe("https://inbox.example");
  });

  it("stores http://localhost", async () => {
    await save("http://localhost");
    const saved = JSON.parse(await readFile(process.env.AGENTPOSTOFFICE_CONFIG!, "utf8")) as { baseUrl: string };
    expect(saved.baseUrl).toBe("http://localhost");
  });

  it("stores http://127.0.0.1", async () => {
    await save("http://127.0.0.1");
    const saved = JSON.parse(await readFile(process.env.AGENTPOSTOFFICE_CONFIG!, "utf8")) as { baseUrl: string };
    expect(saved.baseUrl).toBe("http://127.0.0.1");
  });

  it("stores http://[::1]", async () => {
    await save("http://[::1]:8787");
    const saved = JSON.parse(await readFile(process.env.AGENTPOSTOFFICE_CONFIG!, "utf8")) as { baseUrl: string };
    expect(saved.baseUrl).toBe("http://[::1]:8787");
  });

  it("rejects http://example.com before writing config", async () => {
    await expect(save("http://example.com")).rejects.toThrow(/https:\/\/[\s\S]*loopback/i);
    await expect(readFile(process.env.AGENTPOSTOFFICE_CONFIG!, "utf8")).rejects.toThrow();
  });
});
