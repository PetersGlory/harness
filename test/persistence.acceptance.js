const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const http = require("http");
const { WebSocket } = require("ws");

require("dotenv").config();

const { pool, query } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");
const { migrate } = require("../db/migrate");

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function collector(ws) {
  const frames = [];
  const waiters = [];

  ws.on("message", (data) => {
    let frame;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      return;
    }
    const index = frames.length;
    frames.push(frame);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i];
      if (index < waiter.start) continue;
      if (waiter.predicate(frame)) {
        waiters.splice(i, 1)[0].resolve(frame);
      }
    }
  });

  function waitFor(predicate, timeoutMs = 10000, start = 0) {
    for (let i = Math.max(0, start); i < frames.length; i += 1) {
      if (predicate(frames[i])) return Promise.resolve(frames[i]);
    }
    const timeoutError = new Error(`frame timeout after ${timeoutMs}ms`);
    Error.captureStackTrace(timeoutError, waitFor);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        start: frames.length,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(waiter);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(timeoutError);
      }, timeoutMs);
      waiters.push(waiter);
    });
  }

  return {
    frames,
    waitFor,
    waitFrom(start, predicate, timeoutMs = 10000) {
      return waitFor(predicate, timeoutMs, start);
    },
  };
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function closeSocket(ws) {
  if (!ws) return Promise.resolve();
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve();
    const timer = setTimeout(resolve, 1000);
    if (timer.unref) timer.unref();
    ws.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.close();
  });
}

async function connect(base, token) {
  const wsUrl = base.replace(/^http/, "ws");
  const ws = await openSocket(
    `${wsUrl}/desktop?token=${encodeURIComponent(token)}`
  );
  const c = collector(ws);
  c.ws = ws;
  c.send = (type, payload) => {
    const id = uuid();
    ws.send(
      JSON.stringify({
        v: "1",
        channel: "desktop",
        id,
        seq: 0,
        ts: Date.now(),
        type,
        payload,
        signature: "",
      })
    );
    return id;
  };
  c.waitAck = (id, status, timeoutMs = 10000) =>
    c.waitFor(
      (f) =>
        f.type === "ack" &&
        f.payload?.refId === id &&
        (!status || f.payload?.status === status),
      timeoutMs
    );
  return c;
}

async function post(base, route, body) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

async function login(base, email, password) {
  const res = await post(base, "/auth/login", { email, password });
  assert.strictEqual(res.status, 200);
  assert.ok(res.json.accessToken);
  return res.json.accessToken;
}

async function closeServer(server) {
  const closed = new Promise((resolve) => server.httpServer.close(resolve));
  server.httpServer.closeAllConnections?.();
  await closed;
}

test(
  "persistence acceptance: memory, attachments, groups, settings, restart",
  { timeout: 90000 },
  async (t) => {
    try {
      await pool.query("SELECT 1");
    } catch {
      t.skip("MySQL is not reachable; set DB_* in .env and run npm run migrate");
      return;
    }

    await migrate({ closePool: false });

    process.env.MAX_ATTACHMENT_BYTES = "4096";
    delete process.env.ATTACHMENT_MAX_BYTES;
    process.env.GROUP_MAX_MEMBERS = "3";
    process.env.ATTACHMENT_STAGE_TTL_MS = "3600000";
    process.env.SETTINGS_PHOTO_MAX_CHARS = "2000000";
    process.env.SETTINGS_PHOTO_MAX_BYTES = "1500000";
    process.env.PUBLIC_BASE_URL = "https://files.example.test/";
    process.env.OLLAMA_THINK = "false";

    const tenantA = uuid();
    const tenantB = uuid();
    const suffix = `${Date.now()}`;
    const password = "Password123!";
    const passwordHash = await hashPassword(password);
    const policyId = uuid();
    const ids = {
      host: uuid(),
      member: uuid(),
      third: uuid(),
      outsider: uuid(),
      other: uuid(),
    };
    const emails = {
      host: `host-${suffix}@example.com`,
      member: `member-${suffix}@example.com`,
      third: `third-${suffix}@example.com`,
      outsider: `outsider-${suffix}@example.com`,
      other: `other-${suffix}@example.com`,
    };

    const mockOllama = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch {
          parsed = {};
        }
        if (!parsed.stream) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ message: { content: "group reply" }, done: true })
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.write(JSON.stringify({ message: { content: "group " } }) + "\n");
        res.write(
          JSON.stringify({ message: { content: "reply" }, done: true }) + "\n"
        );
        res.end();
      });
    });
    await new Promise((resolve) =>
      mockOllama.listen(0, "127.0.0.1", resolve)
    );
    process.env.OLLAMA_API_URL = `http://127.0.0.1:${mockOllama.address().port}/api/chat`;

    const clients = [];
    let started = null;

    try {
      await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [
        tenantA,
        "Persistence A",
      ]);
      await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [
        tenantB,
        "Persistence B",
      ]);

      for (const key of ["host", "member", "third", "outsider"]) {
        await query(
          "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'member')",
          [
            ids[key],
            tenantA,
            emails[key],
            passwordHash,
            key.charAt(0).toUpperCase() + key.slice(1),
          ]
        );
      }
      await query(
        "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'member')",
        [ids.other, tenantB, emails.other, passwordHash, "Other"]
      );
      await query(
        "INSERT INTO policies (id, tenant_id, version, document_json, status) VALUES (?, ?, 1, ?, 'published')",
        [
          policyId,
          tenantA,
          JSON.stringify({
            tools: { allow: ["system.info"] },
            settings: { lockedFields: ["tone"] },
          }),
        ]
      );

      started = await require("../server").start(0);
      let base = `http://127.0.0.1:${started.httpServer.address().port}`;

      const tokens = {};
      for (const key of ["host", "member", "third", "outsider", "other"]) {
        tokens[key] = await login(base, emails[key], password);
      }

      const host1 = await connect(base, tokens.host);
      const host2 = await connect(base, tokens.host);
      const member = await connect(base, tokens.member);
      const third = await connect(base, tokens.third);
      const outsider = await connect(base, tokens.outsider);
      const other = await connect(base, tokens.other);
      clients.push(
        host1.ws,
        host2.ws,
        member.ws,
        third.ws,
        outsider.ws,
        other.ws
      );

      await host1.waitFor(
        (f) => f.type === "settings.updated" && f.payload?.version === 0
      );
      await other.waitFor(
        (f) => f.type === "settings.updated" && f.payload?.version === 0
      );

      const invalidPaths = [
        "../secret.md",
        "/memory.md",
        "documents/../memory.md",
        "documents/a/b.md",
        "documents/a\\b.md",
        "documents//escape.md",
        `documents/${"a".repeat(65)}.md`,
        "documents/file.exe",
        "memory.MD",
        "documents/.md",
        `documents/${"b".repeat(70)}.md`,
      ];
      for (const file of invalidPaths) {
        const id = host1.send("memory.save", {
          file,
          content: "nope",
          requestId: uuid(),
        });
        const ack = await host1.waitAck(id, "rejected");
        assert.strictEqual(ack.payload.detail, "invalid_path");
      }

      const missingRead = host1.send("memory.read", { file: "memory.md" });
      const missingAck = await host1.waitAck(missingRead, "rejected");
      assert.strictEqual(missingAck.payload.detail, "not_found");

      let mark1 = host1.frames.length;
      let mark2 = host2.frames.length;
      const memFirstId = host1.send("memory.save", {
        file: "memory.md",
        content: "v1 memory",
        requestId: uuid(),
      });
      await host1.waitAck(memFirstId, "accepted");
      const memV1 = await host2.waitFrom(
        mark2,
        (f) =>
          f.type === "memory.state" &&
          f.payload?.file === "memory.md" &&
          f.payload?.version === 1
      );
      assert.strictEqual(memV1.payload.content, "v1 memory");
      assert.ok(
        host1.frames
          .slice(mark1)
          .some(
            (f) =>
              f.type === "memory.state" &&
              f.payload?.file === "memory.md" &&
              f.payload?.version === 1
          )
      );

      mark2 = host2.frames.length;
      const staleId = host2.send("memory.save", {
        file: "memory.md",
        content: "stale",
        baseSha256: "",
        requestId: uuid(),
      });
      const staleAck = await host2.waitAck(staleId, "rejected");
      assert.strictEqual(staleAck.payload.detail, "conflict");
      const conflictState = await host2.waitFrom(
        mark2,
        (f) =>
          f.type === "memory.state" &&
          f.payload?.file === "memory.md" &&
          f.payload?.version === 1
      );
      assert.strictEqual(conflictState.payload.content, "v1 memory");

      mark2 = host2.frames.length;
      const memV2Id = host1.send("memory.save", {
        file: "memory.md",
        content: "v2 memory",
        baseSha256: sha256("v1 memory"),
        requestId: uuid(),
      });
      await host1.waitAck(memV2Id, "accepted");
      await host2.waitFrom(
        mark2,
        (f) =>
          f.type === "memory.state" &&
          f.payload?.file === "memory.md" &&
          f.payload?.version === 2
      );

      const dupRequestId = uuid();
      mark2 = host2.frames.length;
      const memV3Id = host1.send("memory.save", {
        file: "memory.md",
        content: "final memory",
        baseSha256: sha256("v2 memory"),
        requestId: dupRequestId,
      });
      await host1.waitAck(memV3Id, "accepted");
      await host2.waitFrom(
        mark2,
        (f) =>
          f.type === "memory.state" &&
          f.payload?.file === "memory.md" &&
          f.payload?.version === 3
      );
      const dupMemId = host1.send("memory.save", {
        file: "memory.md",
        content: "final memory",
        baseSha256: sha256("v2 memory"),
        requestId: dupRequestId,
      });
      const dupMemAck = await host1.waitAck(dupMemId, "duplicate");
      assert.strictEqual(dupMemAck.payload.status, "duplicate");
      const memRows = await query(
        "SELECT content, version FROM memory_files WHERE user_id = ? AND tenant_id = ? AND file = ?",
        [ids.host, tenantA, "memory.md"]
      );
      assert.strictEqual(memRows.length, 1);
      assert.strictEqual(memRows[0].content, "final memory");
      assert.strictEqual(Number(memRows[0].version), 3);

      const docPath = "documents/d1.md";
      let docId = host1.send("memory.save", {
        file: docPath,
        content: "# One",
        baseSha256: "",
        requestId: uuid(),
      });
      await host1.waitAck(docId, "accepted");

      const minimalManifest = JSON.stringify({ version: 1, documents: [] });
      let manifestId = host1.send("memory.save", {
        file: "documents/manifest.json",
        content: minimalManifest,
        baseSha256: "",
        requestId: uuid(),
      });
      await host1.waitAck(manifestId, "accepted");

      const invalidManifest = JSON.stringify({
        version: 1,
        documents: [
          { id: "d1", kind: "bad", name: "Bad", updatedAt: 1 },
        ],
      });
      manifestId = host1.send("memory.save", {
        file: "documents/manifest.json",
        content: invalidManifest,
        baseSha256: sha256(minimalManifest),
        requestId: uuid(),
      });
      const invalidManifestAck = await host1.waitAck(manifestId, "rejected");
      assert.strictEqual(
        invalidManifestAck.payload.detail,
        "invalid:manifest"
      );

      const manifestWithExtras = JSON.stringify({
        version: 1,
        documents: [
          {
            id: "d1",
            kind: "word",
            name: "Doc One",
            updatedAt: 123,
            collectionId: "c1",
            tags: ["x"],
          },
        ],
        collections: [{ id: "c1", name: "Collection" }],
      });
      mark1 = host1.frames.length;
      manifestId = host1.send("memory.save", {
        file: "documents/manifest.json",
        content: manifestWithExtras,
        baseSha256: sha256(minimalManifest),
        requestId: uuid(),
      });
      await host1.waitAck(manifestId, "accepted");
      const manifestState = await host1.waitFrom(
        mark1,
        (f) =>
          f.type === "memory.state" &&
          f.payload?.file === "documents/manifest.json" &&
          f.payload?.version === 2
      );
      assert.strictEqual(manifestState.payload.content, manifestWithExtras);

      const quotaId = host1.send("memory.save", {
        file: "agent.md",
        content: "x".repeat(5242881),
        baseSha256: "",
        requestId: uuid(),
      });
      const quotaAck = await host1.waitAck(quotaId, "rejected", 20000);
      assert.strictEqual(quotaAck.payload.detail, "quota_exceeded");
      const agentRows = await query(
        "SELECT file FROM memory_files WHERE user_id = ? AND tenant_id = ? AND file = ?",
        [ids.host, tenantA, "agent.md"]
      );
      assert.strictEqual(agentRows.length, 0);

      mark1 = host1.frames.length;
      let id = host1.send("memory.read", { file: "memory.md" });
      await host1.waitAck(id, "accepted");
      const readFinal = await host1.waitFrom(
        mark1,
        (f) => f.type === "memory.state" && f.payload?.file === "memory.md"
      );
      assert.strictEqual(readFinal.payload.content, "final memory");
      assert.strictEqual(readFinal.payload.version, 3);

      mark1 = host1.frames.length;
      id = host1.send("memory.read", { file: "documents/manifest.json" });
      await host1.waitAck(id, "accepted");
      const readManifest = await host1.waitFrom(
        mark1,
        (f) =>
          f.type === "memory.state" &&
          f.payload?.file === "documents/manifest.json"
      );
      assert.strictEqual(readManifest.payload.content, manifestWithExtras);

      mark1 = host1.frames.length;
      id = host1.send("memory.read", { file: docPath });
      await host1.waitAck(id, "accepted");
      const readDoc = await host1.waitFrom(
        mark1,
        (f) => f.type === "memory.state" && f.payload?.file === docPath
      );
      assert.strictEqual(readDoc.payload.content, "# One");

      mark1 = other.frames.length;
      id = other.send("memory.save", {
        file: "memory.md",
        content: "tenant B memory",
        requestId: uuid(),
      });
      await other.waitAck(id, "accepted");
      await other.waitFrom(
        mark1,
        (f) =>
          f.type === "memory.state" &&
          f.payload?.file === "memory.md" &&
          f.payload?.version === 1
      );
      const tenantARows = await query(
        "SELECT content FROM memory_files WHERE user_id = ? AND tenant_id = ? AND file = ?",
        [ids.host, tenantA, "memory.md"]
      );
      assert.strictEqual(tenantARows[0].content, "final memory");

      let markHost1 = host1.frames.length;
      let markHost2 = host2.frames.length;
      id = host1.send("settings.update", {
        baseVersion: 0,
        agentName: "Nova",
      });
      await host1.waitAck(id, "accepted");
      const setV1 = await host2.waitFrom(
        markHost2,
        (f) =>
          f.type === "settings.updated" &&
          f.payload?.version === 1 &&
          f.payload?.agentName === "Nova"
      );
      assert.strictEqual(setV1.payload.version, 1);
      assert.ok(
        host1.frames
          .slice(markHost1)
          .some(
            (f) =>
              f.type === "settings.updated" &&
              f.payload?.version === 1 &&
              f.payload?.agentName === "Nova"
          )
      );

      const photoUri = `data:image/png;base64,${Buffer.from(
        "png-photo-data"
      ).toString("base64")}`;
      markHost1 = host1.frames.length;
      markHost2 = host2.frames.length;
      id = host1.send("settings.update", {
        baseVersion: 1,
        photo: photoUri,
      });
      await host1.waitAck(id, "accepted");
      const setV2 = await host1.waitFrom(
        markHost1,
        (f) =>
          f.type === "settings.updated" &&
          f.payload?.version === 2 &&
          f.payload?.photo === photoUri
      );
      assert.strictEqual(setV2.payload.photo, photoUri);
      await host2.waitFrom(
        markHost2,
        (f) =>
          f.type === "settings.updated" &&
          f.payload?.version === 2 &&
          f.payload?.photo === photoUri
      );

      markHost1 = host1.frames.length;
      markHost2 = host2.frames.length;
      id = host2.send("settings.update", {
        baseVersion: 2,
        photo: "",
      });
      await host2.waitAck(id, "accepted");
      const cleared = await host1.waitFrom(
        markHost1,
        (f) =>
          f.type === "settings.updated" && f.payload?.version === 3
      );
      assert.ok(!cleared.payload.photo);
      const cleared2 = await host2.waitFrom(
        markHost2,
        (f) =>
          f.type === "settings.updated" && f.payload?.version === 3
      );
      assert.ok(!cleared2.payload.photo);

      const oversizePhoto = "data:image/png;base64," + "A".repeat(2000001);
      id = host1.send("settings.update", {
        baseVersion: 3,
        photo: oversizePhoto,
      });
      let rejected = await host1.waitAck(id, "rejected", 20000);
      assert.strictEqual(rejected.payload.detail, "photo_too_large");

      id = host1.send("settings.update", {
        baseVersion: 3,
        photo: "data:image/gif;base64,AAAA",
      });
      rejected = await host1.waitAck(id, "rejected");
      assert.strictEqual(rejected.payload.detail, "invalid:photo");

      id = host1.send("settings.update", {
        baseVersion: 3,
        photo: "data:image/png;base64,@@@@",
      });
      rejected = await host1.waitAck(id, "rejected");
      assert.strictEqual(rejected.payload.detail, "invalid:photo");

      id = host1.send("settings.update", {
        baseVersion: 3,
        photo: "data:image/png;base64,AAA",
      });
      rejected = await host1.waitAck(id, "rejected");
      assert.strictEqual(rejected.payload.detail, "invalid:photo");

      id = host1.send("settings.update", { baseVersion: 3, photo: null });
      rejected = await host1.waitAck(id, "rejected");
      assert.strictEqual(rejected.payload.detail, "invalid:photo");

      markHost1 = host1.frames.length;
      id = host1.send("settings.update", {
        baseVersion: 1,
        agentName: "Stale",
      });
      const staleSettingsAck = await host1.waitAck(id, "rejected");
      assert.strictEqual(staleSettingsAck.payload.detail, "version_conflict");
      const authoritative = await host1.waitFrom(
        markHost1,
        (f) =>
          f.type === "settings.updated" &&
          f.payload?.version === 3 &&
          f.payload?.agentName === "Nova"
      );
      assert.strictEqual(authoritative.payload.version, 3);

      id = host1.send("settings.update", {
        baseVersion: 3,
        tone: "warm",
      });
      rejected = await host1.waitAck(id, "rejected");
      assert.strictEqual(rejected.payload.detail, "policy_locked");

      const bigPhotoBytes = Buffer.alloc(400000, 7);
      const bigPhoto = `data:image/png;base64,${bigPhotoBytes.toString(
        "base64"
      )}`;
      markHost1 = host1.frames.length;
      markHost2 = host2.frames.length;
      id = host1.send("settings.update", {
        baseVersion: 3,
        photo: bigPhoto,
      });
      const bigPhotoAck = await host1.waitAck(id, null, 20000);
      assert.strictEqual(bigPhotoAck.payload.status, "accepted");
      const setV4 = await host1.waitFrom(
        markHost1,
        (f) =>
          f.type === "settings.updated" &&
          f.payload?.version === 4 &&
          f.payload?.photo === bigPhoto,
        20000
      );
      assert.strictEqual(setV4.payload.photo, bigPhoto);
      await host2.waitFrom(
        markHost2,
        (f) =>
          f.type === "settings.updated" &&
          f.payload?.version === 4 &&
          f.payload?.photo === bigPhoto,
        20000
      );

      mark1 = other.frames.length;
      id = other.send("settings.update", {
        baseVersion: 0,
        agentName: "Other",
      });
      await other.waitAck(id, "accepted");
      await other.waitFrom(
        mark1,
        (f) =>
          f.type === "settings.updated" &&
          f.payload?.version === 1 &&
          f.payload?.agentName === "Other"
      );
      const hostSettingsRows = await query(
        "SELECT version, doc_json FROM settings WHERE user_id = ? AND tenant_id = ?",
        [ids.host, tenantA]
      );
      assert.strictEqual(hostSettingsRows.length, 1);
      assert.strictEqual(Number(hostSettingsRows[0].version), 4);
      assert.strictEqual(
        JSON.parse(hostSettingsRows[0].doc_json).agentName,
        "Nova"
      );

      const groupId = uuid();
      markHost1 = host1.frames.length;
      id = host1.send("group.create", { groupId, name: "Alpha" });
      await host1.waitAck(id, "accepted");
      await host1.waitFrom(
        markHost1,
        (f) =>
          f.type === "group.list" &&
          f.payload?.groups?.some((g) => g.groupId === groupId)
      );

      const markMember = member.frames.length;
      id = host1.send("group.add_member", {
        groupId,
        email: emails.member,
      });
      await host1.waitAck(id, "accepted");
      const memberList = await member.waitFrom(
        markMember,
        (f) =>
          f.type === "group.list" &&
          f.payload?.groups?.some(
            (g) =>
              g.groupId === groupId &&
              g.members.includes(ids.host) &&
              g.members.includes(ids.member)
          )
      );
      assert.ok(memberList.payload.groups.find((g) => g.groupId === groupId));

      id = host1.send("group.add_member", {
        groupId,
        email: emails.member,
      });
      let ack = await host1.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "already_member");

      id = host1.send("group.add_member", {
        groupId,
        email: emails.third,
      });
      await host1.waitAck(id, "accepted");

      id = host1.send("group.add_member", {
        groupId,
        email: emails.outsider,
      });
      ack = await host1.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "group_full");
      const membersInDb = await query(
        "SELECT user_id FROM group_members WHERE group_id = ?",
        [groupId]
      );
      assert.strictEqual(membersInDb.length, 3);
      assert.ok(!membersInDb.some((row) => row.user_id === ids.outsider));

      const outMark = outsider.frames.length;
      id = outsider.send("group.sync", { requestId: uuid() });
      await outsider.waitAck(id, "accepted");
      const outsiderGroups = await outsider.waitFrom(
        outMark,
        (f) => f.type === "group.list"
      );
      assert.ok(
        !outsiderGroups.payload.groups.some((g) => g.groupId === groupId)
      );

      id = outsider.send("group.message", {
        groupId,
        clientMsgId: "outsider-1",
        text: "Should fail",
        mode: "ask",
      });
      ack = await outsider.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "not_a_member");

      id = outsider.send("group.open", { groupId, requestId: uuid() });
      ack = await outsider.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "not_a_member");

      id = other.send("group.open", { groupId, requestId: uuid() });
      ack = await other.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "not_found");

      markHost1 = host1.frames.length;
      id = host1.send("group.set_admin", {
        groupId,
        userId: ids.member,
        admin: true,
      });
      await host1.waitAck(id, "accepted");
      await host1.waitFrom(
        markHost1,
        (f) =>
          f.type === "group.list" &&
          f.payload?.groups?.some(
            (g) =>
              g.groupId === groupId && g.admins.includes(ids.member)
          )
      );

      id = member.send("group.set_admin", {
        groupId,
        userId: ids.third,
        admin: true,
      });
      ack = await member.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "member_changes_host_only");

      id = host1.send("group.set_admin", {
        groupId,
        userId: ids.host,
        admin: false,
      });
      ack = await host1.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "host_is_admin");

      id = host1.send("group.set_admin", {
        groupId,
        userId: ids.member,
        admin: true,
      });
      ack = await host1.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "unchanged");

      id = host1.send("group.routine.list", {
        groupId,
        requestId: uuid(),
      });
      ack = await host1.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "not_implemented");
      id = host1.send("group.routine.upsert", {
        groupId,
        name: "Team",
        intervalMs: 60000,
        prompt: "Status",
      });
      ack = await host1.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "not_implemented");
      id = host1.send("group.routine.delete", {
        groupId,
        routineId: uuid(),
      });
      ack = await host1.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "not_implemented");
      assert.ok(
        !host1.frames.some((f) => f.type === "group.routine.state")
      );

      async function upload(payload) {
        const uploadId = host1.send("attachment.upload", payload);
        return host1.waitAck(uploadId);
      }

      const emptyUpload = await upload({
        ref: "att-empty",
        name: "empty.txt",
        mime: "text/plain",
        size: 0,
        data: "",
      });
      assert.strictEqual(emptyUpload.payload.status, "rejected");
      assert.strictEqual(emptyUpload.payload.detail, "data_required");

      const badRef = await upload({
        ref: "r".repeat(129),
        name: "bad.txt",
        mime: "text/plain",
        data: Buffer.from("bad").toString("base64"),
      });
      assert.strictEqual(badRef.payload.detail, "invalid_ref");

      const badName = await upload({
        ref: "att-badname",
        name: "..",
        mime: "text/plain",
        data: Buffer.from("bad").toString("base64"),
      });
      assert.strictEqual(badName.payload.detail, "invalid_name");

      const badData = await upload({
        ref: "att-baddata",
        name: "bad.txt",
        mime: "text/plain",
        data: "@@@@",
      });
      assert.strictEqual(badData.payload.detail, "invalid_data");

      const mismatch = await upload({
        ref: "att-mismatch",
        name: "bad.txt",
        mime: "text/plain",
        size: 4,
        data: Buffer.from("hello").toString("base64"),
      });
      assert.strictEqual(mismatch.payload.detail, "size_mismatch");

      const unsupported = await upload({
        ref: "att-unsupported",
        name: "evil.gif",
        mime: "image/png",
        size: 4,
        data: Buffer.from("evil").toString("base64"),
      });
      assert.strictEqual(unsupported.payload.detail, "unsupported_type");

      const tooLargeBytes = Buffer.alloc(4097, 65);
      const tooLarge = await upload({
        ref: "att-big",
        name: "big.txt",
        mime: "text/plain",
        size: tooLargeBytes.length,
        data: tooLargeBytes.toString("base64"),
      });
      assert.strictEqual(tooLarge.payload.detail, "too_large");

      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
      ]);
      const mdBytes = Buffer.from("# Notes\nGroup attachment");
      const oldBytes = Buffer.from("old staged attachment");

      let accepted = await upload({
        ref: "att-png",
        name: "../../evil.png",
        mime: "image/png",
        size: pngBytes.length,
        data: pngBytes.toString("base64"),
      });
      assert.strictEqual(accepted.payload.status, "accepted");

      accepted = await upload({
        ref: "att-md",
        name: "notes.md",
        mime: "text/markdown",
        size: mdBytes.length,
        data: mdBytes.toString("base64"),
      });
      assert.strictEqual(accepted.payload.status, "accepted");

      accepted = await upload({
        ref: "att-old",
        name: "old.txt",
        mime: "text/plain",
        size: oldBytes.length,
        data: oldBytes.toString("base64"),
      });
      assert.strictEqual(accepted.payload.status, "accepted");

      const stagedRows = await query(
        "SELECT ref, tenant_id, user_id, name, sha256, group_message_id FROM attachments WHERE tenant_id = ? AND ref IN (?, ?, ?)",
        [tenantA, "att-png", "att-md", "att-old"]
      );
      assert.strictEqual(stagedRows.length, 3);
      const pngRow = stagedRows.find((row) => row.ref === "att-png");
      assert.strictEqual(pngRow.name, ".._.._evil.png");
      assert.strictEqual(pngRow.tenant_id, tenantA);
      assert.strictEqual(pngRow.user_id, ids.host);
      assert.strictEqual(pngRow.sha256, sha256(pngBytes));
      assert.strictEqual(pngRow.group_message_id, null);

      id = member.send("group.message", {
        groupId,
        clientMsgId: "member-steal",
        text: "Can I use host attachment?",
        mode: "ask",
        attachments: [{ ref: "att-png" }],
      });
      ack = await member.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "attachment_not_found");

      id = host1.send("group.message", {
        groupId,
        clientMsgId: "bad-attachments",
        text: "Bad list",
        mode: "ask",
        attachments: "not-an-array",
      });
      ack = await host1.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "invalid_attachments");

      id = host1.send("group.message", {
        groupId,
        clientMsgId: "bad-attachment-item",
        text: "Bad item",
        mode: "ask",
        attachments: [{ ref: "" }],
      });
      ack = await host1.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "invalid_attachment");

      id = host1.send("group.message", {
        groupId,
        clientMsgId: "dup-refs",
        text: "Dup refs",
        mode: "ask",
        attachments: [{ ref: "att-md" }, { ref: "att-md" }],
      });
      ack = await host1.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "invalid_attachment");

      markHost2 = host2.frames.length;
      markHost1 = host1.frames.length;
      const memberMark = member.frames.length;
      id = host1.send("group.message", {
        groupId,
        clientMsgId: "gm-1",
        text: "See attached",
        mode: "ask",
        attachments: [{ ref: "att-png" }, { ref: "att-md" }],
      });
      await host1.waitAck(id, "accepted");
      const turn = await host2.waitFrom(
        markHost2,
        (f) =>
          f.type === "group.turn" &&
          f.payload?.groupId === groupId &&
          f.payload?.message?.clientMsgId === "gm-1"
      );
      assert.strictEqual(turn.payload.message.text, "See attached");
      assert.strictEqual(turn.payload.message.senderId, ids.host);
      assert.strictEqual(turn.payload.message.senderName, emails.host);
      assert.deepStrictEqual(
        turn.payload.message.attachments.map((item) => item.ref),
        ["att-png", "att-md"]
      );
      for (const attachment of turn.payload.message.attachments) {
        assert.deepStrictEqual(Object.keys(attachment).sort(), [
          "kind",
          "name",
          "ref",
          "url",
        ]);
        assert.strictEqual(
          attachment.url,
          `https://files.example.test/v1/attachments/${encodeURIComponent(
            attachment.ref
          )}`
        );
      }
      assert.strictEqual(turn.payload.message.attachments[0].kind, "image");
      assert.strictEqual(turn.payload.message.attachments[1].kind, "text");
      assert.deepStrictEqual(
        turn.payload.message.attachments.map((item) => item.name),
        [".._.._evil.png", "notes.md"]
      );
      await host1.waitFrom(
        markHost1,
        (f) =>
          f.type === "group.turn" &&
          f.payload?.message?.clientMsgId === "gm-1"
      );
      await member.waitFrom(
        memberMark,
        (f) =>
          f.type === "group.turn" &&
          f.payload?.message?.clientMsgId === "gm-1"
      );
      await host1.waitFor(
        (f) =>
          f.type === "group.message.done" && f.payload?.groupId === groupId,
        10000
      );

      id = host1.send("group.message", {
        groupId,
        clientMsgId: "gm-1",
        text: "See attached",
        mode: "ask",
        attachments: [{ ref: "att-png" }, { ref: "att-md" }],
      });
      const dupGroupAck = await host1.waitAck(id, "duplicate");
      assert.strictEqual(dupGroupAck.payload.status, "duplicate");
      const gmRows = await query(
        "SELECT id FROM group_messages WHERE tenant_id = ? AND group_id = ? AND client_msg_id = ?",
        [tenantA, groupId, "gm-1"]
      );
      assert.strictEqual(gmRows.length, 1);

      id = host1.send("group.message", {
        groupId,
        clientMsgId: "gm-2",
        text: "Reuse",
        mode: "ask",
        attachments: [{ ref: "att-md" }],
      });
      ack = await host1.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "attachment_in_use");

      id = member.send("group.message", {
        groupId,
        clientMsgId: "member-use",
        text: "Use staged old",
        mode: "ask",
        attachments: [{ ref: "att-old" }],
      });
      ack = await member.waitAck(id, "rejected");
      assert.strictEqual(ack.payload.detail, "attachment_not_found");

      const linkedRows = await query(
        "SELECT ref, group_message_id FROM attachments WHERE tenant_id = ? AND ref IN (?, ?)",
        [tenantA, "att-png", "att-md"]
      );
      assert.strictEqual(linkedRows.length, 2);
      for (const row of linkedRows) {
        assert.ok(row.group_message_id);
        assert.strictEqual(row.group_message_id, gmRows[0].id);
      }

      const transcriptMark = member.frames.length;
      const openId = member.send("group.open", {
        groupId,
        requestId: uuid(),
      });
      await member.waitAck(openId, "accepted");
      const transcript = await member.waitFrom(
        transcriptMark,
        (f) =>
          f.type === "group.transcript" &&
          f.payload?.groupId === groupId &&
          Array.isArray(f.payload.messages)
      );
      const userTurn = transcript.payload.messages.find(
        (m) => m.role === "user" && m.clientMsgId === "gm-1"
      );
      assert.ok(userTurn);
      assert.strictEqual(userTurn.text, "See attached");
      assert.strictEqual(userTurn.id, turn.payload.message.id);
      assert.strictEqual(userTurn.senderId, ids.host);
      assert.deepStrictEqual(
        userTurn.attachments,
        turn.payload.message.attachments
      );

      const downloadBase = `${base}/v1/attachments/att-png`;
      let download = await fetch(downloadBase);
      assert.strictEqual(download.status, 401);

      download = await fetch(downloadBase, {
        headers: { Authorization: `Bearer ${tokens.outsider}` },
      });
      assert.strictEqual(download.status, 404);

      download = await fetch(downloadBase, {
        headers: { Authorization: `Bearer ${tokens.other}` },
      });
      assert.strictEqual(download.status, 404);

      download = await fetch(downloadBase, {
        headers: { Authorization: `Bearer ${tokens.host}` },
      });
      assert.strictEqual(download.status, 200);
      assert.strictEqual(download.headers.get("content-type"), "image/png");
      assert.strictEqual(
        download.headers.get("x-content-type-options"),
        "nosniff"
      );
      assert.strictEqual(
        download.headers.get("content-length"),
        String(pngBytes.length)
      );
      assert.ok(
        download.headers
          .get("content-disposition")
          .includes('filename=".._.._evil.png"')
      );
      assert.ok(
        Buffer.from(await download.arrayBuffer()).equals(pngBytes)
      );

      download = await fetch(downloadBase, {
        headers: {
          Authorization: `Bearer ${tokens.member}`,
          Origin: "tauri://localhost",
        },
      });
      assert.strictEqual(download.status, 200);
      assert.strictEqual(
        download.headers.get("access-control-allow-origin"),
        "tauri://localhost"
      );
      assert.ok(
        Buffer.from(await download.arrayBuffer()).equals(pngBytes)
      );

      download = await fetch(downloadBase, {
        headers: {
          Authorization: `Bearer ${tokens.member}`,
          Origin: "http://tauri.localhost",
        },
      });
      assert.strictEqual(download.status, 200);
      assert.strictEqual(
        download.headers.get("access-control-allow-origin"),
        "http://tauri.localhost"
      );
      await download.arrayBuffer();

      await query(
        "UPDATE attachments SET created_at = DATE_SUB(NOW(), INTERVAL 2 HOUR) WHERE tenant_id = ? AND ref IN (?, ?)",
        [tenantA, "att-old", "att-png"]
      );
      const cleanup = require("../services/attachmentCleanup");
      const removed = await cleanup.runOnce();
      assert.ok(Number(removed) >= 1);
      const remainingRefs = await query(
        "SELECT ref FROM attachments WHERE tenant_id = ? AND ref IN (?, ?, ?)",
        [tenantA, "att-png", "att-md", "att-old"]
      );
      assert.deepStrictEqual(
        remainingRefs.map((row) => row.ref).sort(),
        ["att-md", "att-png"]
      );

      download = await fetch(downloadBase, {
        headers: { Authorization: `Bearer ${tokens.member}` },
      });
      assert.strictEqual(download.status, 200);
      assert.ok(
        Buffer.from(await download.arrayBuffer()).equals(pngBytes)
      );

      await Promise.all(clients.map((ws) => closeSocket(ws)));
      await closeServer(started);
      started = null;

      started = await require("../server").start(0);
      base = `http://127.0.0.1:${started.httpServer.address().port}`;
      const restartedToken = await login(base, emails.host, password);
      const restarted = await connect(base, restartedToken);
      clients.push(restarted.ws);

      const restartedSettings = await restarted.waitFor(
        (f) =>
          f.type === "settings.updated" &&
          f.payload?.version === 4 &&
          f.payload?.agentName === "Nova" &&
          f.payload?.photo === bigPhoto,
        20000
      );
      assert.strictEqual(restartedSettings.payload.version, 4);
      assert.strictEqual(restartedSettings.payload.photo, bigPhoto);

      let restartMark = restarted.frames.length;
      id = restarted.send("memory.read", { file: "memory.md" });
      await restarted.waitAck(id, "accepted");
      const restartedMemory = await restarted.waitFrom(
        restartMark,
        (f) => f.type === "memory.state" && f.payload?.file === "memory.md"
      );
      assert.strictEqual(restartedMemory.payload.content, "final memory");
      assert.strictEqual(restartedMemory.payload.version, 3);

      restartMark = restarted.frames.length;
      id = restarted.send("memory.read", {
        file: "documents/manifest.json",
      });
      await restarted.waitAck(id, "accepted");
      const restartedManifest = await restarted.waitFrom(
        restartMark,
        (f) =>
          f.type === "memory.state" &&
          f.payload?.file === "documents/manifest.json"
      );
      assert.strictEqual(
        restartedManifest.payload.content,
        manifestWithExtras
      );

      restartMark = restarted.frames.length;
      id = restarted.send("memory.read", { file: docPath });
      await restarted.waitAck(id, "accepted");
      const restartedDoc = await restarted.waitFrom(
        restartMark,
        (f) => f.type === "memory.state" && f.payload?.file === docPath
      );
      assert.strictEqual(restartedDoc.payload.content, "# One");

      restartMark = restarted.frames.length;
      id = restarted.send("group.open", {
        groupId,
        requestId: uuid(),
      });
      await restarted.waitAck(id, "accepted");
      const restartedTranscript = await restarted.waitFrom(
        restartMark,
        (f) =>
          f.type === "group.transcript" &&
          f.payload?.groupId === groupId
      );
      const persistedTurn = restartedTranscript.payload.messages.find(
        (m) => m.role === "user" && m.clientMsgId === "gm-1"
      );
      assert.ok(persistedTurn);
      assert.strictEqual(persistedTurn.text, "See attached");
      assert.strictEqual(persistedTurn.id, turn.payload.message.id);
      assert.deepStrictEqual(
        persistedTurn.attachments,
        turn.payload.message.attachments
      );

      download = await fetch(
        `${base}/v1/attachments/att-png`,
        {
          headers: { Authorization: `Bearer ${restartedToken}` },
        }
      );
      assert.strictEqual(download.status, 200);
      assert.ok(
        Buffer.from(await download.arrayBuffer()).equals(pngBytes)
      );
    } finally {
      await Promise.all(clients.map((ws) => closeSocket(ws)));
      if (started) {
        await closeServer(started);
      }
      mockOllama.closeAllConnections?.();
      await new Promise((resolve) => mockOllama.close(resolve));
      await query("DELETE FROM tenants WHERE id IN (?, ?)", [
        tenantA,
        tenantB,
      ]);
      await pool.end();
    }
  }
);
