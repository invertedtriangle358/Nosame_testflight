import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";

const root = new URL("../", import.meta.url);

test("V-01 V-06 build runs same-origin scripts and fonts with restrictive CSP", async () => {
    const html = await readFile(new URL("dist/index.html", root), "utf8");
    const js = await readFile(new URL("dist/main.js", root), "utf8");
    const css = await readFile(new URL("dist/style.css", root), "utf8");
    assert.match(html, /http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self';/);
    assert.match(html, /connect-src wss:; object-src 'none'; base-uri 'none'; form-action 'none'/);
    assert.match(html, /<meta name="referrer" content="no-referrer"/);
    assert.doesNotMatch(html, /unsafe-inline|unsafe-eval|fonts\.(?:googleapis|gstatic)|<script[^>]*src="https?:/);
    assert.doesNotMatch(js, /esm\.sh|from\s*["']nostr-tools/);
    assert.match(css, /url\(["']?\.?\/?fonts\//);
    assert.doesNotMatch(css, /url\(["']?https?:/);
    const licenses = await readdir(new URL("dist/licenses/", root));
    assert.ok(licenses.some((file) => file.startsWith("nostr-tools@")));
    assert.ok(licenses.some((file) => file.startsWith("@fontsource-sawarabi-mincho@")));
});

test("V-10 the Pages workflow pins actions and deploys only after verification", async () => {
    const workflow = await readFile(new URL(".github/workflows/static.yml", root), "utf8");
    for (const use of workflow.matchAll(/uses:\s+actions\/[\w-]+@(\S+)/g)) assert.match(use[1], /^[a-f0-9]{40}$/);
    assert.match(workflow, /npm ci[\s\S]*npm test[\s\S]*npm audit --audit-level=high[\s\S]*npm run build[\s\S]*npm run test:build[\s\S]*path: dist/);
    assert.match(workflow, /deploy:[\s\S]*needs: verify[\s\S]*pages: write[\s\S]*id-token: write/);
    const files = await readdir(new URL("dist/", root));
    assert.deepEqual(files.sort(), ["THIRD-PARTY-NOTICES.txt", "fonts", "index.html", "licenses", "main.js", "style.css"]);
});
