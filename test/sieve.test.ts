import { describe, expect, it } from "vitest";
import { compileSieve, evaluateSieve, SieveValidationError } from "../packages/sieve/src/index.js";

const welcomeScript = `
require ["envelope", "vacation"];

if allof (
  envelope :is "to" "itworks@agentpostoffice.com",
  header :is "subject" "Agent Post Office installation check"
) {
  vacation :days 365 :handle "installation-welcome-v1" :subject "It works"
    "Welcome to Agent Post Office.";
  stop;
}
`;

function context(subject: string) {
  return {
    envelopeFrom: "person@example.net",
    envelopeTo: "inbox@example.com",
    headers: { subject },
    size: 20,
  };
}

describe("Agent Post Office Sieve autoresponder profile", () => {
  it("compiles and evaluates the envelope plus vacation profile", () => {
    const compiled = compileSieve(welcomeScript);
    expect(evaluateSieve(compiled, {
      envelopeFrom: "person@example.net",
      envelopeTo: "itworks@agentpostoffice.com",
      headers: { subject: "Agent Post Office installation check" },
      size: 120,
    })).toEqual({
      kind: "vacation",
      days: 365,
      handle: "installation-welcome-v1",
      subject: "It works",
      reason: "Welcome to Agent Post Office.",
    });
  });

  it("returns no action when a condition does not match", () => {
    const compiled = compileSieve(welcomeScript);
    expect(evaluateSieve(compiled, {
      envelopeFrom: "person@example.net",
      envelopeTo: "itworks@agentpostoffice.com",
      headers: { subject: "Something else" },
      size: 120,
    })).toBeNull();
  });

  it("rejects capabilities and delivery actions outside the profile", () => {
    expect(() => compileSieve('require ["redirect"]; redirect "victim@example.net";'))
      .toThrow(SieveValidationError);
    expect(() => compileSieve('forward "victim@example.net";')).toThrow(SieveValidationError);
    expect(() => compileSieve('require ["body"]; if body :contains "secret" { stop; }'))
      .toThrow(/unsupported/i);
    expect(() => compileSieve('require ["envelope"]; if envelope :regex "to" ".*" { stop; }'))
      .toThrow(/unsupported/i);
  });

  it("matches glob wildcards and finishes a many-star miss quickly", () => {
    const invoice = compileSieve(`
      require ["vacation"];
      if header :matches "subject" "*invoice*" {
        vacation :days 1 "noted";
      }
    `);
    expect(evaluateSieve(invoice, context("Please pay this invoice today"))?.reason).toBe("noted");
    expect(evaluateSieve(invoice, context("hello"))).toBeNull();

    const oneCharacter = compileSieve(`
      require ["vacation"];
      if header :matches "subject" "a?c" {
        vacation :days 1 "one";
      }
    `);
    expect(evaluateSieve(oneCharacter, context("abc"))?.reason).toBe("one");
    expect(evaluateSieve(oneCharacter, context("ac"))).toBeNull();

    const pattern = `${"*a".repeat(12)}*b`;
    const compiled = compileSieve(`
      require ["vacation"];
      if header :matches "subject" "${pattern}" {
        vacation :days 1 "slow";
      }
    `);
    const started = Date.now();
    expect(evaluateSieve(compiled, context("a".repeat(30)))).toBeNull();
    expect(Date.now() - started).toBeLessThan(200);
  });

  it("enforces bounded source and nesting", () => {
    expect(() => compileSieve("#".repeat(65_537))).toThrow(/64 KiB/i);
    const nested = `${"if true {".repeat(33)}${"}".repeat(33)}`;
    expect(() => compileSieve(nested)).toThrow(/nesting/i);
  });
});
