import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

for (const file of ["app.js", "mobile.js"]) {
  test(`${file}: parent navigation crosses home and stops at root`, async () => {
    const source = readFileSync(new URL("../web/public/" + file, import.meta.url), "utf8");
    const element = { innerHTML: "", value: "", scrollTop: 0 };
    const c = createContext({
      treeDir: "", treeHome: "/Users/test", treeKids: [], newTab: "tree", newSel: 0,
      $: () => element, apiGet: async () => ({ dirs: [] }),
      renderNewList: () => {}, t: () => "launch here", esc: (s: string) => s,
      escAttr: (s: string) => s, shortCwd: (s: string) => s, projName: (s: string) => s,
    });
    const start = source.indexOf("async function loadTree(dir)");
    const end = source.indexOf(file === "app.js" ? "function newFiltered()" : "// 既存のパス一覧", start);
    const code = source.slice(start, end);
    runInContext(file === "app.js" ? code : code + "}", c);
    for (const [path, parent] of [["/Users/test/project/", "/Users/test"], ["/Users/test", "/Users"], ["/Users", "/"], ["/", null]] as const) {
      c.path = path;
      await runInContext("loadTree(path)", c);
      if (file === "app.js") {
        const rows = runInContext("treeRows()", c);
        expect(rows.find((r: any) => r.up)?.cwd ?? null).toBe(parent);
        expect(rows[0].cwd).toBe(path === "/" ? "/" : path.replace(/\/+$/, ""));
      } else {
        expect(element.innerHTML.includes('class="nitem up"')).toBe(parent !== null);
        if (parent) expect(element.innerHTML).toContain(`data-dir="${parent}"`);
      }
    }
  });
}
