// Apply only to a dedicated ToChat DSH home and the pinned plugin version.
import { readFile, writeFile, copyFile, realpath, rename } from 'node:fs/promises';
import path from 'node:path';

const home = await realpath(process.argv[2]);
const plugin = await realpath(path.join(home, 'profiles/web/node_modules/dsh-web-service'));
if (path.relative(home, plugin).startsWith('..')) throw new Error('DSH plugin is outside the dedicated home');
const manifest = JSON.parse(await readFile(path.join(plugin, 'package.json'), 'utf8'));
if (manifest.version !== '0.10.4') throw new Error('Unsupported dsh-web-service version');
const file = path.join(plugin, 'lib/streaming.js');
const helper = path.join(plugin, 'lib/tochat-attachments.mjs');
await copyFile(new URL('./dsh-attachments.mjs', import.meta.url), helper+'.tmp');
await rename(helper+'.tmp', helper);
let js = await readFile(file, 'utf8');
const original = js;
if (!js.includes('./tochat-attachments.mjs')) {
  const anchor = "    const contentBlocks = [{ type: 'text', text: input.prompt }];";
  if (js.split(anchor).length !== 2) throw new Error('Unexpected DSH prompt implementation');
  js = "import { attachmentContent } from './tochat-attachments.mjs';\n" + js.replace(anchor,
    "    const contentBlocks = input.tochatFiles === undefined ? [{ type: 'text', text: input.prompt }]\n" +
    "        : await attachmentContent(ctx, resolvedAgent, sessionId, input, input.tochatAbort);\n"+
    "    input.tochatAbort?.throwIfAborted();");
  // A POST request can finish reading its body before the response SSE ends.
  js = js.replace("req.on('close', () => {\n            cleanup();",
    "const tochatAbort = new AbortController();\n"+
    "        res.on('close', () => {\n            tochatAbort.abort();\n            cleanup();")
    .replace('() => submitPromptToSession(ctx, sessionId, body)', '() => submitPromptToSession(ctx, sessionId, { ...body, tochatAbort: tochatAbort.signal })');
}
const routes = 'export function registerStreamingRoutes(ctx, router) {';
if (!js.includes("router.get('/tochat/capabilities'")) {
  if (js.split(routes).length !== 2) throw new Error('Unexpected DSH streaming routes');
  js = js.replace(routes, routes+"\n    router.get('/tochat/capabilities', (_req, res) => sendJson(res, 200, { ok: true, data: { originalAttachments: 1 } }));");
}
if (js !== original) {
  await writeFile(file+'.tmp', js, 'utf8');
  await rename(file+'.tmp', file);
}
