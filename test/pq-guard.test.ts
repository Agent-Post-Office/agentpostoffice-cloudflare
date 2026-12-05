import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SOURCE_EXT = /\.(?:[cm]?ts|tsx|[cm]?js)$/;
const ASYMMETRIC_ALGORITHM = String.raw`\b(?:RSASSA-PKCS1-v1_5|RSA-PSS|RSA-OAEP|ECDSA|ECDH|Ed25519|Ed448|EdDSA)\b`;

describe("post-quantum source guard", () => {
  it("flags cleartext base URLs and classical asymmetric patterns", () => {
    expect(scanSource('const n = Math.random();')).toContain("Math.random");
    expect(scanSource('createHash("md5")')).toContain("md5");
    expect(scanSource('createHash("sha1")')).toContain("sha1");
    expect(scanSource('createHash("SHA-1")')).toContain("sha1");
    expect(scanSource('crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"])')).toContain("asymmetric");
    expect(scanSource('crypto.subtle.sign({ name: "Ed25519" }, key, data)')).toContain("asymmetric");
    expect(scanSource('generateKeyPair("ed25519", options)')).toContain("generateKeyPair");
    expect(scanSource('generateKeyPairSync("rsa", options)')).toContain("generateKeyPair");
    expect(scanSource('createSign("RSA-SHA256")')).toContain("createSign");
    expect(scanSource('const baseUrl = "http://example.com/v1";')).toContain("http://example.com");
    expect(scanSource('fetch("http://127.0.0.1.example.com/mcp")')).toContain("http://127.0.0.1.example.com");
  });

  it("allows SHA-256, loopback http, and comments", () => {
    const clean = [
      'crypto.subtle.digest("SHA-256", bytes)',
      'createHash("sha256")',
      'crypto.subtle.sign("HMAC", key, data)',
      'const baseUrl = "http://localhost:8787";',
      'const baseUrl = "http://127.0.0.1:8787";',
      'const baseUrl = "http://[::1]:8787/health";',
      'const baseUrl = "https://inbox.example";',
      '// Math.random() md5 sha1 createSign("RSA-SHA256") http://example.com\nconst ok = 1;',
      '/* generateKeyPair("ed25519") http://example.com */\nconst ok = 1;',
    ];
    for (const source of clean) expect(scanSource(source), source).toEqual([]);
  });

  it("finds none of those patterns under packages/*/src or tools", async () => {
    const files = await sourceFiles();
    expect(files.length).toBeGreaterThan(10);
    const findings: string[] = [];
    for (const file of files) {
      const source = await readFile(file, "utf8");
      for (const hit of scanSource(source)) findings.push(`${file}: ${hit}`);
    }
    expect(findings).toEqual([]);
  });
});

function scanSource(source: string): string[] {
  const code = stripComments(source);
  const hits: string[] = [];
  if (/\bMath\.random\s*\(/.test(code)) hits.push("Math.random");
  if (/\bmd5\b/i.test(code)) hits.push("md5");
  if (/\bsha-?1\b/i.test(code)) hits.push("sha1");
  if (/\bgenerateKeyPair(?:Sync)?\s*\(/.test(code)) hits.push("generateKeyPair");
  if (/\bcreateSign\s*\(/.test(code)) hits.push("createSign");
  const subtle = new RegExp(String.raw`\bcrypto\.subtle\.(?:generateKey|sign)\s*\([\s\S]{0,400}?${ASYMMETRIC_ALGORITHM}`, "i");
  if (subtle.test(code)) hits.push("asymmetric");
  for (const match of code.matchAll(/http:\/\/([^\s"'`<>\\/]+)/g)) {
    const authority = (match[1] ?? "").replace(/[),.;]+$/, "");
    if (!isLoopbackAuthority(authority)) hits.push(`http://${authority}`);
  }
  return hits;
}

function stripComments(source: string): string {
  const withoutBlocks = source.replace(/\/\*[\s\S]*?\*\//g, "");
  return withoutBlocks.replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function isLoopbackAuthority(authority: string): boolean {
  const at = authority.lastIndexOf("@");
  const hostport = at >= 0 ? authority.slice(at + 1) : authority;
  let host = hostport;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end >= 0 ? host.slice(1, end) : host;
  } else {
    host = host.replace(/:\d+$/, "");
  }
  host = host.toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  const parts = host.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  return parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

async function sourceFiles(): Promise<string[]> {
  const roots = ["tools"];
  for (const entry of await readdir("packages", { withFileTypes: true })) {
    if (entry.isDirectory()) roots.push(join("packages", entry.name, "src"));
  }
  const files: string[] = [];
  for (const root of roots) files.push(...await walk(root));
  return files.sort();
}

async function walk(directory: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else if (entry.isFile() && SOURCE_EXT.test(entry.name) && !entry.name.endsWith(".d.ts")) files.push(path);
  }
  return files;
}
