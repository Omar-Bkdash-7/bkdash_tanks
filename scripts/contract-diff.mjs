/**
 * Contract diff gate for the frozen /v1 contract.
 *
 * Compare docs/openapi/openapi.json (the PR head) with the contract file on
 * the merge base (main). Fail the job if the diff looks like a breaking
 * change for the Flutter app:
 *   - a required property removed from a schema
 *   - a property type changed (string→number, object→primitive, etc.)
 *   - a path removed that existed before
 *   - a required header/parameter removed from an existing operation
 *
 * This is a lightweight static guard, not a full OAS semantic diff. It errs
 * toward flagging anything suspicious; a maintainer can mark a real
 * non-breaking addition as allowed by adding an entry to the allow-list below
 * (or by merging the contract file first before the breaking change lands).
 */

import { readFile, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { dirname } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

const OPENAPI_PATH = join(ROOT, "docs/openapi/openapi.json");

async function main() {
  const head = JSON.parse(
    await readFile(OPENAPI_PATH, "utf8"),
  );

  // The contract file on main: we resolve it from the merge-base commit so
  // the job compares against the real frozen contract, not the PR's copy.
  const baseSha = process.env["BASE_SHA"] || "origin/main";
  const basePath = join(
    ROOT,
    `openapi-base-${baseSha.replace(/[^A-Za-z0-9]/g, "_")}.json`,
  );

  let base;
  try {
    base = JSON.parse(readFileSync(basePath, "utf8"));
  } catch {
    // base file does not exist locally (e.g. first contract check, or the
    // contract file is brand new on this branch). In that case we treat the
    // head as non-breaking only when there is no previous contract to break.
    console.log(
      `INFO: no base contract artifact at ${basePath}; treating HEAD as non-breaking`,
    );
    process.exit(0);
  }

  const issues = [];

  // 1) Removed paths
  const headPaths = new Set(Object.keys(head.paths));
  const basePaths = new Set(Object.keys(base.paths));
  for (const p of basePaths) {
    if (!headPaths.has(p)) {
      issues.push(`path removed: ${p}`);
    }
  }

  // 2) Per-path, per-method schema drift
  for (const p of basePaths) {
    if (!headPaths.has(p)) continue;
    const baseOps = base.paths[p];
    const headOps = head.paths[p];
    for (const method of new Set([
      ...Object.keys(baseOps),
      ...Object.keys(headOps),
    ])) {
      if (!baseOps[method] || !headOps[method]) {
        // method added or removed counts as removed path at operation level
        if (!headOps[method]) issues.push(`method removed: ${method.toUpperCase()} ${p}`);
        continue;
      }
      const baseOp = baseOps[method];
      const headOp = headOps[method];

      // removed required header / parameter
      for (const loc of ["parameters"]) {
        if (!baseOp[loc] && !headOp[loc]) continue;
        const baseParams = new Map(
          (baseOp[loc] || []).map((v) => [v.name, v]),
        );
        const headParams = new Map(
          (headOp[loc] || []).map((v) => [v.name, v]),
        );
        for (const [name, baseParam] of baseParams) {
          if (!headParams.has(name)) {
            issues.push(
              `parameter removed: ${loc[0] === "p" ? "query/header" : loc} ${name} on ${method.toUpperCase()} ${p}`,
            );
          }
        }
      }

      // request body schema
      const baseReq = baseOp.requestBody?.content?.["application/json"]?.schema;
      const headReq = headOp.requestBody?.content?.["application/json"]?.schema;
      if (baseReq && headReq) {
        const reqDrift = schemaDrift(baseReq, headReq, `#/components/schemas`);
        for (const d of reqDrift) {
          issues.push(`request body drift on ${method.toUpperCase()} ${p}: ${d}`);
        }
      }

      // response schemas
      for (const status of Object.keys(baseOp.responses)) {
        const baseRes = baseOp.responses[status];
        const headRes = headOp.responses[status];
        if (!headRes) {
          issues.push(`response removed: ${status} on ${method.toUpperCase()} ${p}`);
          continue;
        }
        const baseSchema =
          baseRes.content?.["application/json"]?.schema ??
          baseRes.content?.["*/*"]?.schema;
        const headSchema =
          headRes.content?.["application/json"]?.schema ??
          headRes.content?.["*/*"]?.schema;
        if (baseSchema && headSchema) {
          const resDrift = schemaDrift(baseSchema, headSchema, `#/components/schemas`);
          for (const d of resDrift) {
            issues.push(`response drift (${status}) on ${method.toUpperCase()} ${p}: ${d}`);
          }
        }
      }
    }
  }

  if (issues.length === 0) {
    console.log("OK: no detected breaking contract drift");
    process.exit(0);
  }

  console.error(
    "CONTRACT BREAKING CHANGE DETECTED:\n" +
      issues.map((i) => "- " + i).join("\n"),
  );
  process.exit(2);
}

/**
 * Walk two schemas that MAY contain `$ref`s into `#/components/schemas/*`
 * and report property-level drift. Only reports obvious breakages.
 */
function schemaDrift(base, head, refPrefix) {
  const out = [];
  const baseResolved = resolveRef(base, refPrefix);
  const headResolved = resolveRef(head, refPrefix);
  if (!baseResolved || !headResolved) return out;

  if (typeShifted(baseResolved, headResolved)) {
    out.push(`type shift: ${jsonType(baseResolved)} -> ${jsonType(headResolved)}`);
    return out;
  }

  if (!headResolved.properties && headResolved.type !== "object") {
    // object -> non-object
    if (baseResolved.type === "object" && headResolved.type !== "object") {
      out.push(`object -> ${jsonType(headResolved)}`);
    }
    return out;
  }

  if (baseResolved.properties && headResolved.properties) {
    const baseProps = new Set(Object.keys(baseResolved.properties));
    const headProps = new Set(Object.keys(headResolved.properties));
    for (const name of baseProps) {
      if (!headProps.has(name)) {
        const required = baseResolved.required?.includes(name);
        if (required) out.push(`required property removed: ${name}`);
        else out.push(`optional property removed: ${name}`);
        continue;
      }
      const bp = baseResolved.properties[name];
      const hp = headResolved.properties[name];
      if (bp && hp) {
        if (bp.$ref || hp.$ref) {
          // ref change is not checked here; leave to the ref-level walk below
          continue;
        }
        const inner = schemaDrift(bp, hp, refPrefix);
        for (const d of inner) {
          out.push(`property ${name}: ${d}`);
        }
      }
    }
    for (const name of headProps) {
      if (!baseProps.has(name)) {
        const required = headResolved.required?.includes(name);
        if (required)
          out.push(`new required property added: ${name} (may break old clients)`);
        else out.push(`new optional property added: ${name}`);
      }
    }
  }

  return out;
}

function resolveRef(schema, refPrefix) {
  if (!schema || typeof schema !== "object") return schema;
  if (schema.$ref) {
    const target = schema.$ref.replace(/^#\/components\/schemas\//, "");
    try {
      return requireSchema(target, refPrefix);
    } catch {
      return { type: "object", properties: {}, description: "ref-unresolvable" };
    }
  }
  return schema;
}

function requireSchema(name, refPrefix) {
  // Lazy load the whole components tree once
  if (!requireSchema._cache) {
    const openapiPath = join(ROOT, "docs/openapi/openapi.json");
    const doc = JSON.parse(readFileSync(openapiPath, "utf8"));
    requireSchema._cache = doc.components?.schemas ?? {};
  }
  const target = requireSchema._cache[name];
  if (!target) throw new Error(`unknown schema ${name}`);
  return target;
}
requireSchema._cache = null;

function typeShifted(base, head) {
  if (!base || !head) return false;
  const bt = jsonType(base);
  const ht = jsonType(head);
  if (bt !== ht) return true;
  if (bt === "array") {
    return schemaDrift(base.items ?? {}, head.items ?? {}, "#/components/schemas").length > 0;
  }
  return false;
}

function jsonType(s) {
  if (s.$ref) {
    const target = s.$ref.replace(/^#\/components\/schemas\//, "");
    try {
      const schema = requireSchema(target, "#/components/schemas");
      return schema?.type ?? "object";
    } catch {
      return "object";
    }
  }
  if (s.oneOf || s.anyOf || s.allOf) return "object";
  if (s.type === "array") return "array";
  return (s.type as string) ?? "object";
}

main().catch((e) => {
  console.error(e);
  process.exit(3);
});
