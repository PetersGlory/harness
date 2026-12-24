const crypto = require("crypto");
require("dotenv").config();
const { WebSocket } = require("ws");

const base = String(process.env.VERIFY_BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const email = process.env.VERIFY_EMAIL;
const password = process.env.VERIFY_PASSWORD;
const verifyGroupId = process.env.VERIFY_GROUP_ID || "";
const createGroup = process.env.VERIFY_CREATE_GROUP === "1";

if (!email || !password) {
  console.error("Set VERIFY_EMAIL and VERIFY_PASSWORD (optional VERIFY_BASE_URL, VERIFY_GROUP_ID, VERIFY_CREATE_GROUP=1).");
  process.exit(2);
}

function fail(message) {
  throw new Error(message);
}

function createClient(ws) {
  const frames = [];
  const waiters = [];
  ws.on("message", (raw) => {
    let frame;
    try {
      frame = JSON.parse(raw.toString());
    } catch {
      return;
    }
    frames.push(frame);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].predicate(frame)) {
        waiters.splice(i, 1)[0].resolve(frame);
      }
    }
  });
  const waitFor = (predicate, timeoutMs = 15000) => {
    const existing = frames.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error("Timed out waiting for server frame"));
      }, timeoutMs);
      const waiter = {
        predicate,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      };
      waiters.push(waiter);
    });
  };
  const send = (type, payload) => {
    const id = crypto.randomUUID();
    ws.send(JSON.stringify({ v: "1", channel: "desktop", id, seq: 0, ts: Date.now(), type, payload, signature: "" }));
    return id;
  };
  const call = async (type, payload) => {
    const id = send(type, payload);
    const ack = await waitFor((f) => f.type === "ack" && f.payload?.refId === id);
    return ack.payload;
  };
  return { frames, waitFor, send, call };
}

async function main() {
  const loginRes = await fetch(`${base}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const loginBody = await loginRes.json().catch(() => null);
  if (loginRes.status !== 200 || !loginBody?.accessToken) {
    fail(`Login failed with HTTP ${loginRes.status}`);
  }
  const token = loginBody.accessToken;
  const auth = { Authorization: `Bearer ${token}` };
  const wsBase = base.replace(/^http/, "ws");
  const ws = new WebSocket(`${wsBase}/desktop?token=${encodeURIComponent(token)}`);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const client = createClient(ws);
  try {
    const initialSettings = await client.waitFor((f) => f.type === "settings.updated");
    const stamp = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

    const invalidPath = await client.call("memory.save", {
      file: "../verify.md",
      content: "nope",
      requestId: crypto.randomUUID(),
    });
    if (invalidPath.status !== "rejected" || invalidPath.detail !== "invalid_path") {
      fail(`Invalid memory path returned ${JSON.stringify(invalidPath)}`);
    }
    console.log("PASS memory invalid_path");

    const missingRead = await client.call("memory.read", { file: "memory.md" });
    if (!(missingRead.status === "accepted" || missingRead.detail === "not_found")) {
      fail(`memory.read memory.md returned ${JSON.stringify(missingRead)}`);
    }
    console.log("PASS memory read");

    const memoryFile = `documents/verify-${stamp}.md`;
    const memoryMark = client.frames.length;
    let result = await client.call("memory.save", {
      file: memoryFile,
      content: "verify v1\n",
      baseSha256: "",
      requestId: crypto.randomUUID(),
    });
    if (result.status !== "accepted") fail(`memory.save v1 returned ${JSON.stringify(result)}`);
    const v1 = await client.waitFor(
      (f) => f.type === "memory.state" && f.payload?.file === memoryFile && f.payload?.version === 1 && client.frames.indexOf(f) >= memoryMark
    );
    const badSave = await client.call("memory.save", {
      file: memoryFile,
      content: "stale\n",
      baseSha256: "0".repeat(64),
      requestId: crypto.randomUUID(),
    });
    if (badSave.status !== "rejected" || badSave.detail !== "conflict") {
      fail(`conflicting memory.save returned ${JSON.stringify(badSave)}`);
    }
    const conflictState = await client.waitFor(
      (f) =>
        f.type === "memory.state" &&
        f.payload?.file === memoryFile &&
        f.payload?.sha256 === v1.payload.sha256 &&
        client.frames.indexOf(f) > client.frames.indexOf(v1)
    );
    if (conflictState.payload.version !== 1) fail("memory conflict state version mismatch");
    result = await client.call("memory.save", {
      file: memoryFile,
      content: "verify v2\n",
      baseSha256: v1.payload.sha256,
      requestId: crypto.randomUUID(),
    });
    if (result.status !== "accepted") fail(`memory.save v2 returned ${JSON.stringify(result)}`);
    await client.waitFor(
      (f) => f.type === "memory.state" && f.payload?.file === memoryFile && f.payload?.version === 2
    );
    console.log("PASS memory save/conflict/version");

    const settingsVersion = Number(initialSettings.payload.version || 0);
    const settingsName = initialSettings.payload.agentName || "Assistant";
    let settingsResult = await client.call("settings.update", {
      baseVersion: settingsVersion,
      agentName: settingsName,
    });
    if (settingsResult.status === "rejected" && settingsResult.detail === "policy_locked") {
      console.log("PASS settings policy_locked");
    } else {
      if (settingsResult.status !== "accepted") fail(`settings.update returned ${JSON.stringify(settingsResult)}`);
      await client.waitFor(
        (f) =>
          f.type === "settings.updated" &&
          f.payload?.version === settingsVersion + 1 &&
          f.payload?.agentName === settingsName
      );
      const stale = await client.call("settings.update", {
        baseVersion: settingsVersion,
        agentName: `${settingsName} stale`,
      });
      if (stale.status !== "rejected" || stale.detail !== "version_conflict") {
        fail(`stale settings.update returned ${JSON.stringify(stale)}`);
      }
      await client.waitFor(
        (f) => f.type === "settings.updated" && f.payload?.version === settingsVersion + 1
      );
      console.log("PASS settings update/version_conflict");
    }

    const syncMark = client.frames.length;
    let syncResult = await client.call("group.sync", { requestId: crypto.randomUUID() });
    if (syncResult.status !== "accepted") fail(`group.sync returned ${JSON.stringify(syncResult)}`);
    const listFrame = await client.waitFor(
      (f) => f.type === "group.list" && client.frames.indexOf(f) >= syncMark
    );
    let groupId = verifyGroupId;
    if (!groupId) {
      groupId = listFrame.payload.groups?.[0]?.groupId || "";
    }
    if (!groupId && createGroup) {
      groupId = crypto.randomUUID();
      const created = await client.call("group.create", { groupId, name: `Verify ${stamp}` });
      if (created.status !== "accepted") fail(`group.create returned ${JSON.stringify(created)}`);
      await client.waitFor(
        (f) => f.type === "group.list" && f.payload?.groups?.some((g) => g.groupId === groupId)
      );
    }
    if (!groupId) {
      console.log("SKIP group/attachment verification: no group found; set VERIFY_GROUP_ID or VERIFY_CREATE_GROUP=1");
      return;
    }

    const ref = `verify-${stamp}`;
    const bytes = Buffer.from(`Verification attachment ${stamp}\n`);
    const uploaded = await client.call("attachment.upload", {
      ref,
      name: "verify.txt",
      mime: "text/plain",
      size: bytes.length,
      data: bytes.toString("base64"),
    });
    if (uploaded.status !== "accepted") fail(`attachment.upload returned ${JSON.stringify(uploaded)}`);
    const clientMsgId = `verify-${stamp}`;
    const turnMark = client.frames.length;
    const sent = await client.call("group.message", {
      groupId,
      clientMsgId,
      text: "Verification attachment message",
      mode: "ask",
      attachments: [{ ref }],
    });
    if (sent.status !== "accepted") fail(`group.message returned ${JSON.stringify(sent)}`);
    const turn = await client.waitFor(
      (f) =>
        client.frames.indexOf(f) >= turnMark &&
        f.type === "group.turn" &&
        f.payload?.groupId === groupId &&
        f.payload?.message?.clientMsgId === clientMsgId
    );
    const attachment = turn.payload.message.attachments?.find((item) => item.ref === ref);
    if (!attachment || !attachment.kind || !attachment.name || !attachment.url) {
      fail(`group.turn attachment shape mismatch: ${JSON.stringify(turn.payload.message.attachments)}`);
    }
    const openMark = client.frames.length;
    const opened = await client.call("group.open", { groupId, requestId: crypto.randomUUID() });
    if (opened.status !== "accepted") fail(`group.open returned ${JSON.stringify(opened)}`);
    const transcript = await client.waitFor(
      (f) => client.frames.indexOf(f) >= openMark && f.type === "group.transcript" && f.payload?.groupId === groupId
    );
    const persisted = transcript.payload.messages.find((m) => m.clientMsgId === clientMsgId);
    if (!persisted || !persisted.attachments?.some((item) => item.ref === ref && item.kind === attachment.kind && item.name === attachment.name && item.url === attachment.url)) {
      fail("group.transcript attachment mismatch");
    }
    console.log("PASS group message/transcript attachment shape");

    const url = /^https?:\/\//.test(attachment.url) ? attachment.url : `${base}${attachment.url}`;
    const download = await fetch(url, { headers: auth });
    if (download.status !== 200) fail(`Attachment download returned HTTP ${download.status}`);
    const downloaded = Buffer.from(await download.arrayBuffer());
    if (!downloaded.equals(bytes)) fail("Attachment download bytes mismatch");
    console.log("PASS authenticated attachment download");
  } finally {
    ws.close();
  }
}

main().catch((err) => {
  console.error(`FAIL ${err.message}`);
  process.exitCode = 1;
});
