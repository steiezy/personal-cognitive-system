import {build} from "esbuild";
import {readFile} from "node:fs/promises";
await build({
  entryPoints: ["worker.mjs"], outfile: "dist/server/index.js", bundle: true,
  format: "esm", target: "es2022", platform: "browser",
  plugins: [{name: "browser-assets", setup(builder) {
    builder.onResolve({filter: /^journal:assets$/}, () => ({path: "assets", namespace: "journal"}));
    builder.onLoad({filter: /.*/, namespace: "journal"}, async () => {
      const assets = {};
      for (const [path, name, type] of [["/", "index.html", "text/html"], ["/style.css", "style.css", "text/css"], ["/app.js", "app.js", "application/javascript"], ["/drafts.js", "drafts.js", "application/javascript"]]) {
        assets[path] = [type, await readFile(new URL("./client/" + name, import.meta.url), "utf8")];
      }
      return {contents: "export default " + JSON.stringify(assets),loader: "js"};
    });
  }}]
});
