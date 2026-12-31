import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { optionalFiles, prepare } from "../../macos/preview.ts";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "local-guest-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project"), pack = join(root, "package"), data = join(root, "profile");
  const options = { project, pack, data, repo: "example/album", entry: "street/old-port" };
  const manifest = { id: "example.album", version: "1.2.1", package: "https://album.invalid/v1/" };
  mkdirSync(project);
  mkdirSync(pack);
  const stamp = (body: string) => ({ bytes: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex") });
  const files = { "index.html": stamp("Hello"), "game.js": stamp("ok()") };
  writeFileSync(join(pack, "index.html"), "Hello");
  writeFileSync(join(pack, "game.js"), "ok()");
  writeFileSync(join(pack, "files.json"), JSON.stringify({ ...manifest, format: 1, files }));
  writeFileSync(join(project, "threert.json"), JSON.stringify(manifest));
  return { root, manifest, options, files };
}

test("preview imports verified startup files into an exclusive local project library", t => {
  const { options, files } = fixture(t);
  const { prefix, link } = prepare(options);
  assert.equal(prefix, "/v1/");
  assert.equal(link, "threert://github.com/example/album/open/street/old-port");
  const blob = join(options.data, "support", "Blobs", files["game.js"].sha256);
  assert.equal(readFileSync(blob, "utf8"), "ok()");
  assert.doesNotThrow(() => prepare({ ...options, entry: "bridge" }));
  assert.throws(() => prepare({ ...options, repo: "another/album" }), /empty test folder/);
  writeFileSync(blob, "broken");
  assert.throws(() => prepare(options), /Damaged/);
});

test("preview never enrolls a public project, external link, unrelated folder or invalid package", t => {
  const { root, manifest, options } = fixture(t);
  assert.throws(() => prepare({ ...options, data: root }), /empty test folder/);
  assert.throws(() => prepare({ ...options, entry: "../another" }), /Invalid repository or entry/);
  const manifestPath = join(options.project, "threert.json");
  for (const url of ["https://example.org/v1/", "https://album.invalid/../v1/", "https://album.invalid/v1/?key=value"]) {
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, package: url }));
    assert.throws(() => prepare(options), /local .invalid/);
  }
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: "3" }));
  assert.throws(() => prepare(options), /do not match/);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(join(options.pack, "index.html"), "HELLO");
  assert.throws(() => prepare(options), /Mismatched/);
  assert(!existsSync(join(options.data, "support", "projects.json")));
});

test("only a local client can request optional digest-named objects from the isolated preview server", async t => {
  const { root, options, files } = fixture(t);
  const file = files["game.js"].sha256 + ".bin";
  mkdirSync(join(options.pack, "objects"));
  writeFileSync(join(options.pack, "objects", file), "ok()");
  const link = files["index.html"].sha256 + ".bin";
  symlinkSync(join(root, "project", "threert.json"), join(options.pack, "objects", link));
  const server = createServer(optionalFiles(options.pack, "/v1/"));
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const host = "http://127.0.0.1:" + address.port, object = host + "/v1/objects/" + file;
  assert.equal(await (await fetch(object)).text(), "ok()");
  assert.equal((await fetch(object, { method: "HEAD" })).headers.get("content-length"), "4");
  assert.equal((await fetch(object, { method: "POST" })).status, 404);
  assert.equal((await fetch(object, { headers: { Origin: "https://example.org" } })).status, 404);
  for (const path of ["/v1/index.html", "/v1/objects/" + link, "/objects/" + file, "/v1/files.json", "/v1/%2F" + file]) {
    assert.equal((await fetch(host + path)).status, 404);
  }
});
