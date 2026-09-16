#!/usr/bin/env node
import { readFileSync, statSync, readdirSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { analyzeProject } from "./analyze.js";

function collectFiles(patterns: string[]): string[] {
  const results: string[] = [];
  for (const pattern of patterns) {
    walk(pattern, results);
  }
  return results;
}

function walk(path: string, results: string[]): void {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return;
  }
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) {
      if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
      walk(`${path}/${entry}`, results);
    }
  } else if (
    stat.isFile() &&
    (path.endsWith(".ts") || path.endsWith(".tsx") || path.endsWith(".js") || path.endsWith(".mjs")) &&
    !path.endsWith(".d.ts")
  ) {
    results.push(path);
  }
}

/** Walks upward from each target looking for the nearest package.json. */
function findPackageJson(targets: string[]): string | undefined {
  for (const target of targets) {
    let dir = resolve(target);
    try {
      if (statSync(dir).isFile()) dir = resolve(dir, "..");
    } catch {
      continue;
    }
    for (let i = 0; i < 6; i++) {
      const candidate = join(dir, "package.json");
      if (existsSync(candidate)) return readFileSync(candidate, "utf8");
      const parent = resolve(dir, "..");
      if (parent === dir) break;
      dir = parent;
    }
  }
  return undefined;
}

function main(): void {
  const args = process.argv.slice(2);
  const command = args[0];

  if (command !== "check" || args.length < 2) {
    console.error("Usage: asyncdrop check <file-or-dir> [more files/dirs...]");
    process.exit(2);
  }

  const targets = args.slice(1);
  const files = collectFiles(targets);

  if (files.length === 0) {
    console.error("asyncdrop: no source files found in the given paths");
    process.exit(2);
  }

  const sources = files.map((f) => ({ fileName: resolve(f), text: readFileSync(f, "utf8") }));
  const packageJsonText = findPackageJson(targets);
  const result = analyzeProject(sources, { packageJsonText });

  if (result.skippedReason) {
    console.log(`asyncdrop: skipped — ${result.skippedReason}`);
    process.exit(0);
  }

  if (result.findings.length === 0) {
    console.log(
      `asyncdrop: scanned ${result.handlersScanned} async route handler(s) across ${files.length} file(s), no unguarded async handlers found.`
    );
    process.exit(0);
  }

  for (const f of result.findings) {
    console.log(`${f.fileName}:${f.line}  [${f.method} ${f.route}] ${f.detail}`);
  }

  console.log(
    `\nasyncdrop: found ${result.findings.length} unguarded async handler finding(s) across ${result.handlersScanned} handler(s) scanned.`
  );
  process.exit(1);
}

main();
