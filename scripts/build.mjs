import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist");
const result = await build({
    absWorkingDir: root,
    entryPoints: ["main.js", "style.css"],
    outdir: dist,
    assetNames: "fonts/[name]-[hash]",
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["firefox115", "chrome120", "safari16.4"],
    minify: true,
    legalComments: "eof",
    loader: { ".woff2": "file", ".woff": "file" },
    metafile: true,
});

await Promise.all(["index.html", "THIRD-PARTY-NOTICES.txt"].map((file) =>
    copyFile(join(root, file), join(dist, file))));
await mkdir(join(dist, "licenses"), { recursive: true });
const packages = new Set();
for (const input of Object.keys(result.metafile.inputs)) {
    const match = /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (match) packages.add(match[1]);
}
for (const name of packages) {
    const source = join(root, "node_modules", name);
    const { version } = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
    await copyFile(join(source, "LICENSE"), join(dist, "licenses", `${name.replaceAll("/", "-")}@${version}.txt`));
}
