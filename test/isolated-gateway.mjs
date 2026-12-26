// Local child for the cross-repository acceptance test. Never imports main,
// credentials or any real sender. Its only routes and principal are synthetic.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DeliveryError } from "../dist/src/errors.js";
import { ConfigSchema } from "../dist/src/config.js";
import { Queue } from "../dist/src/storage/queue.js";
import { PayloadCipher } from "../dist/src/storage/cipher.js";
import { openDatabase } from "../dist/src/storage/database.js";
import { buildServer } from "../dist/src/http/server.js";
import { dispatchOne } from "../dist/src/dispatcher.js";

const [{ dir, token, key, scenario }] = await once(process, "message");
const db = openDatabase(join(dir, "cx.sqlite"));
const queue = new Queue(db, new PayloadCipher(key));
queue.recover();
const route = "shopping-line";
let posts = 0;
let reads = 0;
let response = 0;
let attempts = 0;
const texts = [];
const server = buildServer(() => config, queue, () => true);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
const config = ConfigSchema.parse({
  version: 1, host: "127.0.0.1", port, allowedHosts: ["127.0.0.1:" + port], database: "fixture",
  encryptionKeyEnv: "FIXTURE_KEY", retentionDays: 7, maxPending: 8, urlHosts: [],
  services: [{ id: "cc", enabled: true, tokens: [{ hash: createHash("sha256").update(token).digest("hex"),
    expiresAt: "2099-01-01T00:00:00Z" }], routes: [route], operations: ["send"] }],
  bots: [{ id: "mock", enabled: true, platform: "line", tokenEnv: "FIXTURE_TOKEN", secretEnv: "FIXTURE_SECRET" }],
  routes: [{ id: route, service: "cc", bot: "mock", enabled: scenario !== "forbidden", destination: "synthetic", actors: ["fixture"], operations: ["send"] }],
});

const senders = {
  async line(_bot, target, command, retryKey) {
    assert.equal(target, "synthetic");
    assert.equal(command.text, "1,280円");
    assert.equal(retryKey, db.prepare("SELECT id FROM jobs").get().id);
    attempts++;
    if (scenario === "interrupt") process.exit(75); // persisted sending, no recorded result
    if (scenario === "deadline") throw new DeliveryError("line_transport", 60_000);
    texts.push(command.text);
    return null;
  },
};
async function dispatch() {
  await dispatchOne(() => config, queue, senders);
  if (scenario === "deadline") {
    // Advance only the synthetic job, no system or process clock changes.
    db.prepare("UPDATE jobs SET created=?, available=0 WHERE state='pending' AND attempts=1").run(Date.now() - 23 * 3600000);
    await dispatchOne(() => config, queue, senders);
  }
}
let finished = Promise.resolve();
server.on("request", (req, res) => {
  if (req.method === "POST" && req.url === "/v1/messages") {
    posts++;
    res.once("finish", () => {
      response = res.statusCode;
      if (response === 202 && scenario !== "delayed") finished = dispatch();
    });
  }
  if (req.method === "GET" && req.url.startsWith("/v1/messages/")) reads++;
});
process.on("message", async message => {
  if (scenario === "delayed" && message === "release") {
    await dispatch();
    process.send({ released: true });
    return;
  }
  if (message !== "inspect") return;
  await finished;
  const job = db.prepare("SELECT state,reason,attempts FROM jobs").get();
  process.send({ posts, reads, attempts, response, texts, job, more: !!queue.next() });
});
process.on("disconnect", () => server.close(() => db.close()));
process.send({ port });
