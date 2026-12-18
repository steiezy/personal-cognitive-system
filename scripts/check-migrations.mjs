import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "./browser-assets.mjs";
import { issue } from "./quality-error.mjs";

function sameItems(left, right) {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

export async function checkMigrations({ root = repoRoot } = {}) {
  const issues = [];
  const drizzleDir = path.join(root, "drizzle");
  let names;
  try {
    names = (await readdir(drizzleDir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.endsWith(".sql"))
      .map(entry => entry.name)
      .sort();
  } catch (error) {
    return [issue(
      "R44",
      "drizzle",
      `cannot read SQL migrations (${error.code ?? error.message})`,
      "Keep the drizzle/*.sql files in the repository and rerun npm run verify:quick."
    )];
  }
  if (!names.length) {
    return [issue(
      "R44",
      "drizzle",
      "no SQL migration files were found in drizzle/",
      "Restore the ordered migration files under drizzle/ and rerun npm run verify:quick."
    )];
  }

  const numbers = new Map();
  for (const name of names) {
    const match = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(name);
    if (!match) {
      issues.push(issue(
        "R44",
        `drizzle/${name}`,
        "migration filename must match NNNN_lowercase_name.sql",
        `Rename drizzle/${name} to the next ordered NNNN_name.sql file and update _journal.json and migrations.mjs.`
      ));
      continue;
    }
    const number = Number(match[1]);
    if (numbers.has(number)) {
      issues.push(issue(
        "R44",
        `drizzle/${name}`,
        `duplicate migration number ${match[1]} (already used by drizzle/${numbers.get(number)})`,
        `Rename drizzle/${name} to a unique sequential number and update _journal.json and migrations.mjs.`
      ));
    } else {
      numbers.set(number, name);
    }
  }
  const sortedNumbers = [...numbers.keys()].sort((a, b) => a - b);
  for (let expected = 0; expected < sortedNumbers.length; expected++) {
    if (sortedNumbers[expected] !== expected) {
      issues.push(issue(
        "R44",
        "drizzle",
        `migration numbering is not contiguous: expected ${String(expected).padStart(4, "0")}, found ${String(sortedNumbers[expected]).padStart(4, "0")}`,
        "Number migrations sequentially from 0000 without gaps or duplicates, then update _journal.json and migrations.mjs."
      ));
      break;
    }
  }

  let journalFiles = null;
  try {
    const journal = JSON.parse(await readFile(path.join(drizzleDir, "meta", "_journal.json"), "utf8"));
    if (!Array.isArray(journal?.entries)) throw new Error("entries must be an array");
    const entries = journal.entries;
    const tags = entries.map(entry => entry?.tag);
    const tagCounts = new Map();
    for (const tag of tags) {
      if (typeof tag !== "string" || !tag) {
        issues.push(issue(
          "R44",
          "drizzle/meta/_journal.json",
          "every journal entry must have a string tag",
          "Restore the drizzle migration entries in drizzle/meta/_journal.json."
        ));
        continue;
      }
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      if (tagCounts.get(tag) === 2) {
        issues.push(issue(
          "R44",
          "drizzle/meta/_journal.json",
          `duplicate journal tag ${tag}`,
          "Remove the duplicate entry so each migration is listed exactly once in order."
        ));
      }
    }
    entries.forEach((entry, index) => {
      if (!Number.isInteger(entry?.idx) || entry.idx !== index) {
        issues.push(issue(
          "R44",
          "drizzle/meta/_journal.json",
          `entry ${entry?.tag ?? index} has idx ${entry?.idx}, expected ${index}`,
          "Set journal entry idx values to 0, 1, 2, ... in migration order."
        ));
      }
    });
    journalFiles = entries
      .map(entry => typeof entry?.tag === "string" && entry.tag ? entry.tag + ".sql" : null)
      .filter(Boolean);
    const fileSet = new Set(names);
    const journalSet = new Set(journalFiles);
    for (const file of names) {
      if (!journalSet.has(file)) {
        issues.push(issue(
          "R44",
          "drizzle/meta/_journal.json",
          `drizzle/${file} is missing from _journal.json entries`,
          `Add {idx: ${names.indexOf(file)}, tag: "${file.slice(0, -4)}"} to drizzle/meta/_journal.json in migration order.`
        ));
      }
    }
    for (const file of journalFiles) {
      if (!fileSet.has(file)) {
        issues.push(issue(
          "R44",
          "drizzle/meta/_journal.json",
          `journal entry ${file.slice(0, -4)} has no matching drizzle/${file}`,
          `Restore drizzle/${file} or remove the stale entry from drizzle/meta/_journal.json.`
        ));
      }
    }
    if (fileSet.size === names.length && journalSet.size === journalFiles.length &&
        names.every(file => journalSet.has(file)) && !sameItems(journalFiles, names)) {
      issues.push(issue(
        "R44",
        "drizzle/meta/_journal.json",
        `journal order [${journalFiles.join(", ")}] does not match migration file order [${names.join(", ")}]`,
        "Reorder drizzle/meta/_journal.json entries to match the numbered drizzle/*.sql files."
      ));
    }
  } catch (error) {
    issues.push(issue(
      "R44",
      "drizzle/meta/_journal.json",
      `cannot read journal (${error.message})`,
      "Restore a valid drizzle/meta/_journal.json listing every migration in order."
    ));
  }

  const localPath = path.join(root, "local.mjs");
  try {
    const localSource = await readFile(localPath, "utf8");
    if (!/^\s*import\s*\{[^}\n]*\bmigrations\b[^}\n]*\}\s*from\s*["']\.\/migrations\.mjs["'];?\s*$/m.test(localSource)) {
      issues.push(issue(
        "R44",
        "local.mjs",
        "local.mjs does not import the migration list from ./migrations.mjs",
        "Import { migrations } from \"./migrations.mjs\" in local.mjs instead of keeping a second hardcoded list."
      ));
    }
  } catch (error) {
    issues.push(issue(
      "R44",
      "local.mjs",
      `cannot read local.mjs (${error.code ?? error.message})`,
      "Restore local.mjs and keep its migration order sourced from ./migrations.mjs."
    ));
  }

  let planned = null;
  try {
    const migrationsUrl = pathToFileURL(path.join(root, "migrations.mjs")).href + "?quality-check=" + Date.now() + "-" + Math.random();
    planned = (await import(migrationsUrl)).migrations;
  } catch (error) {
    issues.push(issue(
      "R44",
      "migrations.mjs",
      `cannot load the side-effect-free migration list (${error.message})`,
      "Keep migrations.mjs free of service startup side effects and export the ordered migrations array."
    ));
  }

  if (planned !== null) {
    if (!Array.isArray(planned)) {
      issues.push(issue(
        "R44",
        "migrations.mjs",
        "migrations export must be an array of SQL file names",
        "Export const migrations = [\"0000_...sql\", ...] from the side-effect-free migrations.mjs module."
      ));
    } else {
      const invalid = planned.filter(name => typeof name !== "string");
      if (invalid.length) {
        issues.push(issue(
          "R44",
          "migrations.mjs",
          "migrations contains non-string entries",
          "List only SQL file names in migrations.mjs."
        ));
      }
      const plannedNames = planned.filter(name => typeof name === "string");
      const seen = new Set();
      for (const name of plannedNames) {
        if (seen.has(name)) {
          issues.push(issue(
            "R44",
            "migrations.mjs",
            `duplicate migration ${name} in local migration order`,
            "List each migration file once in migrations.mjs, in numeric order."
          ));
        }
        seen.add(name);
      }
      const fileSet = new Set(names);
      for (const file of names) {
        if (!seen.has(file)) {
          issues.push(issue(
            "R44",
            "migrations.mjs",
            `drizzle/${file} is missing from the local migration order`,
            `Add "${file}" to migrations.mjs in the same order as drizzle/meta/_journal.json.`
          ));
        }
      }
      for (const file of plannedNames) {
        if (!fileSet.has(file)) {
          issues.push(issue(
            "R44",
            "migrations.mjs",
            `lists ${file}, but drizzle/${file} does not exist`,
            `Create drizzle/${file} and register it in _journal.json, or remove it from migrations.mjs.`
          ));
        }
      }
      const sameSet = plannedNames.length === names.length && fileSet.size === names.length &&
        plannedNames.every(file => fileSet.has(file));
      if (sameSet && !sameItems(plannedNames, names)) {
        issues.push(issue(
          "R44",
          "migrations.mjs",
          `local migration order [${plannedNames.join(", ")}] does not match drizzle file order [${names.join(", ")}]`,
          "Order migrations.mjs exactly like the numbered drizzle/*.sql files and drizzle/meta/_journal.json."
        ));
      }
      if (journalFiles && plannedNames.length === journalFiles.length &&
          plannedNames.every(file => journalFiles.includes(file)) &&
          !sameItems(plannedNames, journalFiles)) {
        issues.push(issue(
          "R44",
          "migrations.mjs",
          `local migration order [${plannedNames.join(", ")}] does not match _journal.json order [${journalFiles.join(", ")}]`,
          "Order migrations.mjs exactly like drizzle/meta/_journal.json."
        ));
      }
    }
  }

  return issues;
}
