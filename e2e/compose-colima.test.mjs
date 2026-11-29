// gaulatti/alcantara#903: the opt-in Colima override only makes LiveKit advertise the loopback address. It keeps
// compose.yml's own LiveKit command otherwise, and nothing on the production path uses it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");
const commandOf = (text) => {
  const start = text.indexOf("\n  livekit:\n");
  const line = text
    .slice(start)
    .split("\n")
    .find((entry) => entry.trim().startsWith("command:"));
  return JSON.parse(line.trim().slice("command:".length));
};

test("the override adds only the loopback node address to LiveKit's own command", () => {
  const base = commandOf(read("compose.yml"));
  const colima = commandOf(read("compose.colima.yml"));
  assert.deepEqual(colima, [...base, "--node-ip", "127.0.0.1"]);
  const services = read("compose.colima.yml")
    .split("\n")
    .filter((line) => /^ {2}[a-z-]+:$/.test(line));
  assert.deepEqual(services, ["  livekit:"]);
});

test("no production or deployment file uses the override", () => {
  const files = [
    ...readdirSync(join(root, ".github/workflows")).map(
      (name) => `.github/workflows/${name}`,
    ),
    ...readdirSync(join(root, "deploy")).map((name) => `deploy/${name}`),
    "backend/Dockerfile",
    "frontend/Dockerfile",
  ];
  for (const file of files) {
    let text;
    try {
      text = read(file);
    } catch {
      continue;
    }
    assert.doesNotMatch(text, /compose\.colima/, file);
  }
});
