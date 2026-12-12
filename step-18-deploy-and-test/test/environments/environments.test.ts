// Step 18: staging and production must never share a resource.
//
// Reads wrangler.jsonc as text and checks that env.staging repeats every
// binding production has (bindings are NOT inherited by an environment, and a
// missing one would only fail at run time) with its OWN ids and names: KV,
// Hyperdrive (so Neon databases), queues, Workflow, rate-limit counters and
// the public URL. The one deliberate exception, the shared D1 sign-in
// database, is checked to be exactly that one (see NOTES.md, "Environments").
import { describe, expect, it } from "vitest";
import wranglerText from "../../wrangler.jsonc?raw";
import { queueRole } from "../../src/import-consumer.js";

/** JSONC to JSON: drops // and /* *\/ comments outside strings. */
function stripComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else out += c;
  }
  return out;
}

type Config = {
  name: string;
  vars: Record<string, string>;
  d1_databases: { binding: string; database_id: string }[];
  hyperdrive: { binding: string; id: string }[];
  kv_namespaces: { binding: string; id: string }[];
  ai?: { binding: string };
  durable_objects: { bindings: { name: string; class_name: string }[] };
  queues: { producers: { binding: string; queue: string }[]; consumers: { queue: string; dead_letter_queue?: string }[] };
  workflows: { name: string; binding: string; class_name: string }[];
  ratelimits: { name: string; namespace_id: string }[];
};

const top = JSON.parse(stripComments(wranglerText)) as Config & { env: { staging: Config } };
const production: Config = top;
const staging = top.env.staging;

const queueNames = (c: Config) => [
  ...new Set([...c.queues.producers.map((p) => p.queue), ...c.queues.consumers.flatMap((q) => [q.queue, q.dead_letter_queue ?? []].flat())]),
];
const sorted = (xs: string[]) => [...xs].sort();

describe("environments (wrangler.jsonc)", () => {
  it("deploys production and staging as two Workers with their own URLs", () => {
    expect(production.name).toBe("learn-mcp-step-18");
    expect(staging.name).toBe("learn-mcp-step-18-staging");
    expect(production.vars.BETTER_AUTH_URL).toMatch(/^https:\/\/learn-mcp-step-18\./);
    expect(staging.vars.BETTER_AUTH_URL).toMatch(/^https:\/\/learn-mcp-step-18-staging\./);
  });

  it("gives staging every binding production has", () => {
    expect(sorted(staging.hyperdrive.map((h) => h.binding))).toEqual(sorted(production.hyperdrive.map((h) => h.binding)));
    expect(sorted(staging.kv_namespaces.map((k) => k.binding))).toEqual(sorted(production.kv_namespaces.map((k) => k.binding)));
    expect(sorted(staging.d1_databases.map((d) => d.binding))).toEqual(sorted(production.d1_databases.map((d) => d.binding)));
    expect(sorted(staging.durable_objects.bindings.map((b) => b.name))).toEqual(sorted(production.durable_objects.bindings.map((b) => b.name)));
    expect(sorted(staging.queues.producers.map((p) => p.binding))).toEqual(sorted(production.queues.producers.map((p) => p.binding)));
    expect(sorted(staging.workflows.map((w) => w.binding))).toEqual(sorted(production.workflows.map((w) => w.binding)));
    expect(sorted(staging.ratelimits.map((r) => r.name))).toEqual(sorted(production.ratelimits.map((r) => r.name)));
    expect(staging.ai?.binding).toBe(production.ai?.binding);
  });

  it("shares no KV namespace, Neon database (Hyperdrive config), queue, Workflow or rate-limit counter", () => {
    const disjoint = (a: string[], b: string[]) => expect(a.filter((x) => b.includes(x))).toEqual([]);
    disjoint(staging.kv_namespaces.map((k) => k.id), production.kv_namespaces.map((k) => k.id));
    disjoint(staging.hyperdrive.map((h) => h.id), production.hyperdrive.map((h) => h.id));
    disjoint(queueNames(staging), queueNames(production));
    disjoint(staging.workflows.map((w) => w.name), production.workflows.map((w) => w.name));
    disjoint(staging.ratelimits.map((r) => r.namespace_id), production.ratelimits.map((r) => r.namespace_id));
  });

  it("names every queue and Workflow after its own Worker", () => {
    for (const [config, other] of [[production, staging], [staging, production]] as const) {
      for (const name of [...queueNames(config), ...config.workflows.map((w) => w.name)]) {
        expect(name.startsWith(`${config.name}-`)).toBe(true);
        // learn-mcp-step-18-staging-... also starts with learn-mcp-step-18-,
        // so check the other way round too.
        if (config === production) expect(name.startsWith(`${other.name}-`)).toBe(false);
      }
    }
  });

  it("routes staging's queues to the same consumers as production's", () => {
    expect(sorted(queueNames(staging).map(queueRole))).toEqual(sorted(queueNames(production).map(queueRole)));
    expect(queueRole("learn-mcp-step-18-staging-order-imports-dlq")).toBe("order-imports-dlq");
  });

  it("shares only the D1 sign-in database, on purpose (free plan: 10 D1 databases)", () => {
    expect(staging.d1_databases.map((d) => d.database_id)).toEqual(production.d1_databases.map((d) => d.database_id));
  });
});
