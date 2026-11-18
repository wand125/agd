import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Codex titles survive more than 200 index rows, temporary loss and partial writes", async () => {
  const home = mkdtempSync(join(tmpdir(), "agd-names-"));
  try {
    const proc = Bun.spawn([process.execPath, "-e", `
      import { mkdirSync, writeFileSync, appendFileSync, renameSync } from "node:fs";
      import { loadCodexNames, codexNameFor } from ${JSON.stringify(join(import.meta.dir, "../web/detect.ts"))};
      const dir = ${JSON.stringify(join(home, ".codex"))};
      mkdirSync(dir, { recursive: true });
      const index = dir + "/session_index.jsonl";
      const row = (id, name) => JSON.stringify({ id, thread_name: name }) + "\\n";
      writeFileSync(index, row("old", "Original title") + Array.from({length: 250}, (_, i) => row("s" + i, "Title " + i)).join(""));
      loadCodexNames();
      const names = [codexNameFor("old")];
      appendFileSync(index, row("old", "Renamed title"));
      loadCodexNames(); names.push(codexNameFor("old"));
      renameSync(index, index + ".backup");
      loadCodexNames(); names.push(codexNameFor("old"));
      writeFileSync(index, '{"id":"old","thread_name":');
      loadCodexNames(); names.push(codexNameFor("old"));
      appendFileSync(index, '"Completed title"}\\n');
      loadCodexNames(); names.push(codexNameFor("old"));
      appendFileSync(index, row("old", "   "));
      loadCodexNames(); names.push(codexNameFor("old"));
      console.log(JSON.stringify(names));
    `], { env: { ...process.env, HOME: home, AGD_CODEX_HOMES: "" }, stdout: "pipe", stderr: "pipe" });
    const [out, err, exit] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    expect(err).toBe("");
    expect(exit).toBe(0);
    expect(JSON.parse(out)).toEqual([
      "Original title", "Renamed title", "Renamed title", "Renamed title", "Completed title", "Completed title",
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
