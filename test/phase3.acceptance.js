const test = require("node:test");
const assert = require("node:assert");
const http = require("http");
const { WebSocket } = require("ws");

require("dotenv").config();

process.env.ROUTINE_POLL_MS = process.env.ROUTINE_POLL_MS || "3600000";
process.env.ATTACHMENT_MAX_BYTES = process.env.ATTACHMENT_MAX_BYTES || "1024";

const { pool, query } = require("../utils/db");
const { hashPassword, uuid } = require("../utils/security");
const { migrate } = require("../db/migrate");

async function call(base, method, route, token, body) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${base}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

function openClient(url) {
  const ws = new WebSocket(url);
  const frames = [];
  const waiters = [];

  ws.on("message", (data) => {
    let frame;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      return;
    }
    frames.push(frame);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (!waiters[i].predicate(frame)) continue;
      const waiter = waiters.splice(i, 1)[0];
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
    }
  });

  function waitFor(predicate, timeout = 8000) {
    const existing = frames.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("frame timeout")), timeout);
      waiters.push({ predicate, resolve, timer });
    });
  }

  function send(type, payload) {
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
  }

  function waitAck(refId, status) {
    return waitFor(
      (frame) =>
        frame.type === "ack" &&
        frame.payload?.refId === refId &&
        (!status || frame.payload?.status === status)
    );
  }

  const opened = new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const closed = new Promise((resolve) => ws.once("close", resolve));

  return { ws, frames, waitFor, send, waitAck, opened, closed };
}

test("phase 3: conversations, routines, groups, attachments, admin writes", { timeout: 90000 }, async (t) => {
  try {
    await pool.query("SELECT 1");
  } catch {
    t.skip("MySQL is not reachable; set DB_* in .env and run npm run migrate");
    return;
  }

  await migrate({ closePool: false });

  const tenantId = uuid();
  const adminId = uuid();
  const memberId = uuid();
  const member2Id = uuid();
  const suffix = Date.now();
  const adminEmail = `p3-admin-${suffix}@example.com`;
  const memberEmail = `p3-member-${suffix}@example.com`;
  const member2Email = `p3-member2-${suffix}@example.com`;
  const password = "Password123!";

  await query("INSERT INTO tenants (id, name) VALUES (?, ?)", [tenantId, "Phase 3 Test"]);
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'admin')",
    [adminId, tenantId, adminEmail, await hashPassword(password), "Admin"]
  );
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'member')",
    [memberId, tenantId, memberEmail, await hashPassword(password), "Member One"]
  );
  await query(
    "INSERT INTO users (id, tenant_id, email, password_hash, display_name, status, role) VALUES (?, ?, ?, ?, ?, 'active', 'member')",
    [member2Id, tenantId, member2Email, await hashPassword(password), "Member Two"]
  );

  const mockOllama = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.write(JSON.stringify({ message: { content: "Hello " } }) + "\n");
    res.write(JSON.stringify({ message: { content: "world" }, done: true }) + "\n");
    res.end();
  });
  await new Promise((resolve) => mockOllama.listen(0, "127.0.0.1", resolve));
  process.env.OLLAMA_API_URL = `http://127.0.0.1:${mockOllama.address().port}/api/chat`;

  const { start } = require("../server");
  const { httpServer } = await start(0);
  const port = httpServer.address().port;
  const base = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/desktop`;

  let client1;
  let client2;

  try {
    // --- Admin auth + step-up ---
    const login = await call(base, "POST", "/v1/admin/auth/login", null, {
      email: adminEmail,
      password,
    });
    assert.strictEqual(login.status, 200);
    const stepUp = await call(
      base,
      "POST",
      "/v1/admin/auth/step-up",
      login.json.accessToken,
      { password }
    );
    assert.strictEqual(stepUp.status, 200);
    const adminToken = stepUp.json.accessToken;

    // --- Admin: group + user create/import/password/support-login ---
    const adminGroup = await call(base, "POST", `/v1/admin/tenants/${tenantId}/groups`, adminToken, {
      name: "Admin Created",
    });
    assert.strictEqual(adminGroup.status, 201);

    const newEmail = `p3-created-${suffix}@example.com`;
    const created = await call(base, "POST", `/v1/admin/tenants/${tenantId}/users`, adminToken, {
      email: newEmail,
      password: "InitialPass123!",
      displayName: "Created User",
      groups: [adminGroup.json.id],
    });
    assert.strictEqual(created.status, 201);
    assert.strictEqual(created.json.email, newEmail);
    const createdId = created.json.id;

    const dup = await call(base, "POST", `/v1/admin/tenants/${tenantId}/users`, adminToken, {
      email: newEmail,
    });
    assert.strictEqual(dup.status, 409);

    const weak = await call(base, "POST", `/v1/admin/tenants/${tenantId}/users`, adminToken, {
      email: `weak-${suffix}@example.com`,
      password: "short",
    });
    assert.strictEqual(weak.status, 400);

    const imported = await call(
      base,
      "POST",
      `/v1/admin/tenants/${tenantId}/users/import`,
      adminToken,
      {
        users: [
          { email: `p3-import-a-${suffix}@example.com`, displayName: "A" },
          { email: `p3-import-b-${suffix}@example.com`, password: "ImportPass123!" },
          { email: "not-an-email" },
        ],
      }
    );
    assert.strictEqual(imported.status, 201);
    assert.strictEqual(imported.json.created.length, 2);
    assert.strictEqual(imported.json.errors.length, 1);

    const initLogin = await call(base, "POST", "/auth/login", null, {
      email: newEmail,
      password: "InitialPass123!",
    });
    assert.strictEqual(initLogin.status, 200);

    const setPw = await call(
      base,
      "POST",
      `/v1/admin/tenants/${tenantId}/users/${createdId}/password`,
      adminToken,
      { password: "RotatedPass123!" }
    );
    assert.strictEqual(setPw.status, 200);
    const oldLogin = await call(base, "POST", "/auth/login", null, {
      email: newEmail,
      password: "InitialPass123!",
    });
    assert.strictEqual(oldLogin.status, 401);
    const newLogin = await call(base, "POST", "/auth/login", null, {
      email: newEmail,
      password: "RotatedPass123!",
    });
    assert.strictEqual(newLogin.status, 200);

    const support = await call(
      base,
      "POST",
      `/v1/admin/tenants/${tenantId}/users/${memberId}/support-login`,
      adminToken
    );
    assert.strictEqual(support.status, 200);
    assert.ok(support.json.handoffToken);
    assert.ok(support.json.launchUrl.startsWith("com.companion.desktop://support?"));
    const exchanged = await call(base, "POST", "/v1/support/exchange", null, {
      handoffToken: support.json.handoffToken,
    });
    assert.strictEqual(exchanged.status, 200);
    assert.strictEqual(exchanged.json.email, memberEmail);
    const replay = await call(base, "POST", "/v1/support/exchange", null, {
      handoffToken: support.json.handoffToken,
    });
    assert.strictEqual(replay.status, 401);

    // --- Admin: modes CRUD ---
    const modeCreate = await call(base, "POST", `/v1/admin/tenants/${tenantId}/modes`, adminToken, {
      name: "Research",
      description: "Deep research",
      triggers: ["research", "lookup"],
    });
    assert.strictEqual(modeCreate.status, 201);
    const modeId = modeCreate.json.id;
    assert.deepStrictEqual(modeCreate.json.triggers, ["research", "lookup"]);

    const modePatch = await call(
      base,
      "PATCH",
      `/v1/admin/tenants/${tenantId}/modes/${modeId}`,
      adminToken,
      { description: "Updated" }
    );
    assert.strictEqual(modePatch.status, 200);
    assert.strictEqual(modePatch.json.description, "Updated");

    // --- Admin: policy subject layering ---
    const policyCreate = await call(
      base,
      "POST",
      `/v1/admin/tenants/${tenantId}/policies`,
      adminToken,
      {
        document: {
          tools: { allow: ["system.info"] },
          subjects: {
            [memberId]: { tools: { allow: ["system.info", "file.read"] } },
          },
        },
      }
    );
    assert.strictEqual(policyCreate.status, 201);
    const publish = await call(
      base,
      "POST",
      `/v1/admin/tenants/${tenantId}/policies/${policyCreate.json.id}/publish`,
      adminToken
    );
    assert.strictEqual(publish.status, 200);

    const tenantPolicy = await call(
      base,
      "GET",
      `/v1/admin/tenants/${tenantId}/policies/effective?subject=${member2Id}`,
      adminToken
    );
    assert.strictEqual(tenantPolicy.status, 200);
    assert.deepStrictEqual(tenantPolicy.json.policy.document.tools.allow, ["system.info"]);
    assert.strictEqual(tenantPolicy.json.policy.document.subjects, undefined);

    const subjectPolicy = await call(
      base,
      "GET",
      `/v1/admin/tenants/${tenantId}/policies/effective?subject=${memberId}`,
      adminToken
    );
    assert.strictEqual(subjectPolicy.status, 200);
    assert.deepStrictEqual(subjectPolicy.json.policy.document.tools.allow, [
      "system.info",
      "file.read",
    ]);
    assert.strictEqual(subjectPolicy.json.policy.document.subjects, undefined);

    const legacyPolicy = await call(
      base,
      "GET",
      `/v1/admin/tenants/${tenantId}/policy/effective?subject=${memberId}`,
      adminToken
    );
    assert.strictEqual(legacyPolicy.status, 200);

    // --- Desktop WS ---
    const memberLogin = await call(base, "POST", "/auth/login", null, {
      email: memberEmail,
      password,
    });
    assert.strictEqual(memberLogin.status, 200);
    const memberToken = memberLogin.json.accessToken;
    const member2Login = await call(base, "POST", "/auth/login", null, {
      email: member2Email,
      password,
    });
    const member2Token = member2Login.json.accessToken;

    client1 = openClient(`${wsUrl}?token=${encodeURIComponent(memberToken)}`);
    await client1.opened;
    client2 = openClient(`${wsUrl}?token=${encodeURIComponent(member2Token)}`);
    await client2.opened;

    // attachment upload (stage) + duplicate
    const attachmentId = client1.send("attachment.upload", {
      ref: "att-1",
      name: "notes.txt",
      mime: "text/plain",
      size: Buffer.byteLength("hello"),
      data: Buffer.from("hello").toString("base64"),
    });
    await client1.waitAck(attachmentId, "accepted");
    const dupAttachment = client1.send("attachment.upload", {
      ref: "att-1",
      name: "notes.txt",
      mime: "text/plain",
      size: 5,
      data: Buffer.from("hello").toString("base64"),
    });
    await client1.waitAck(dupAttachment, "duplicate");

    const tooBigBytes = 1025;
    const tooBig = client1.send("attachment.upload", {
      ref: "att-big",
      name: "big.bin",
      size: tooBigBytes,
      data: Buffer.alloc(tooBigBytes).toString("base64"),
    });
    await client1.waitAck(tooBig, "rejected");

    // user.message with attachment + skillIds
    const conversationId = uuid();
    const clientMsgId = uuid();
    const msgReq = client1.send("user.message", {
      clientMsgId,
      conversationId,
      text: "Hello there",
      mode: "ask",
      attachments: [{ ref: "att-1" }],
      skillIds: [modeId],
    });
    await client1.waitAck(msgReq, "accepted");
    await client1.waitFor(
      (f) => f.type === "agent.message.done" && f.payload.conversationId === conversationId
    );

    // duplicate clientMsgId
    const dupMsg = client1.send("user.message", {
      clientMsgId,
      conversationId,
      text: "Hello there",
      mode: "ask",
    });
    await client1.waitAck(dupMsg, "duplicate");

    // conversation.list
    const listReq = client1.send("conversation.list", { requestId: uuid() });
    await client1.waitAck(listReq, "accepted");
    const listFrame = await client1.waitFor(
      (f) => f.type === "conversation.state" && f.payload.conversations.some((c) => c.conversationId === conversationId)
    );
    const listed = listFrame.payload.conversations.find(
      (c) => c.conversationId === conversationId
    );
    assert.strictEqual(listed.title, "Hello there");
    assert.ok(listed.messageCount >= 2);

    // conversation.open -> conversation.transcript with title + attachments
    const openReq = client1.send("conversation.open", { conversationId, requestId: uuid() });
    await client1.waitAck(openReq, "accepted");
    const transcript = await client1.waitFor(
      (f) => f.type === "conversation.transcript" && f.payload.conversationId === conversationId
    );
    assert.strictEqual(transcript.payload.title, "Hello there");
    const userMsg = transcript.payload.messages.find((m) => m.role === "user");
    assert.strictEqual(userMsg.text, "Hello there");
    assert.ok(Array.isArray(userMsg.attachments));
    assert.strictEqual(userMsg.attachments[0].name, "notes.txt");

    // routine.upsert / delete
    const routineReq = client1.send("routine.upsert", {
      name: "Daily",
      intervalMs: 60000,
      prompt: "Summarize",
    });
    await client1.waitAck(routineReq, "accepted");
    const routineState = await client1.waitFor(
      (f) => f.type === "routine.state" && f.payload.routines.some((r) => r.name === "Daily")
    );
    const routine = routineState.payload.routines.find((r) => r.name === "Daily");
    const routineDel = client1.send("routine.delete", { routineId: routine.id });
    await client1.waitAck(routineDel, "accepted");
    await client1.waitFor(
      (f) =>
        f.type === "routine.state" &&
        !f.payload.routines.some((r) => r.id === routine.id)
    );

    // --- Groups over WS ---
    const groupId = uuid();
    const groupCreate = client1.send("group.create", { groupId, name: "Ops" });
    await client1.waitAck(groupCreate, "accepted");
    await client1.waitFor(
      (f) => f.type === "group.list" && f.payload.groups.some((g) => g.groupId === groupId)
    );

    // second user syncs and sees nothing yet, then add_member
    const sync2 = client2.send("group.sync", { requestId: uuid() });
    await client2.waitAck(sync2, "accepted");
    await client2.waitFor((f) => f.type === "group.list");

    const addMember = client1.send("group.add_member", { groupId, email: member2Email });
    await client1.waitAck(addMember, "accepted");
    const group2List = await client2.waitFor(
      (f) =>
        f.type === "group.list" &&
        f.payload.groups.some((g) => g.groupId === groupId && g.members.includes(member2Id))
    );
    assert.ok(group2List.payload.groups.find((g) => g.groupId === groupId).admins.includes(memberId));

    const already = client1.send("group.add_member", { groupId, email: member2Email });
    const alreadyAck = await client1.waitAck(already);
    assert.strictEqual(alreadyAck.payload.status, "rejected");
    assert.strictEqual(alreadyAck.payload.detail, "already_member");

    const unknown = client1.send("group.add_member", {
      groupId,
      email: `nobody-${suffix}@example.com`,
    });
    const unknownAck = await client1.waitAck(unknown);
    assert.strictEqual(unknownAck.payload.detail, "unknown_user");

    // set_admin (host remains admin, cannot be changed)
    const setHost = client1.send("group.set_admin", { groupId, userId: memberId, admin: false });
    const setHostAck = await client1.waitAck(setHost);
    assert.strictEqual(setHostAck.payload.detail, "host_is_admin");

    const setAdmin = client1.send("group.set_admin", { groupId, userId: member2Id, admin: true });
    await client1.waitAck(setAdmin, "accepted");
    await client1.waitFor(
      (f) =>
        f.type === "group.list" &&
        f.payload.groups.some((g) => g.groupId === groupId && g.admins.includes(member2Id))
    );

    // group.routine.list/upsert/delete
    const grList = client1.send("group.routine.list", { groupId, requestId: uuid() });
    await client1.waitAck(grList, "accepted");
    await client1.waitFor((f) => f.type === "group.routine.state" && f.payload.groupId === groupId);

    const grUpsert = client1.send("group.routine.upsert", {
      groupId,
      name: "Team sync",
      intervalMs: 60000,
      prompt: "Post status",
    });
    await client1.waitAck(grUpsert, "accepted");
    const grState = await client1.waitFor(
      (f) =>
        f.type === "group.routine.state" &&
        f.payload.groupId === groupId &&
        f.payload.routines.some((r) => r.name === "Team sync")
    );
    const groupRoutine = grState.payload.routines.find((r) => r.name === "Team sync");
    const grDelete = client1.send("group.routine.delete", {
      groupId,
      routineId: groupRoutine.id,
    });
    await client1.waitAck(grDelete, "accepted");
    await client1.waitFor(
      (f) =>
        f.type === "group.routine.state" &&
        f.payload.groupId === groupId &&
        f.payload.routines.length === 0
    );

    // group.open transcript (empty) + group.message
    const gOpen = client2.send("group.open", { groupId, requestId: uuid() });
    await client2.waitAck(gOpen, "accepted");
    await client2.waitFor((f) => f.type === "group.transcript" && f.payload.groupId === groupId);

    const groupMsgId = uuid();
    const gMsg = client1.send("group.message", {
      groupId,
      clientMsgId: "gmsg-1",
      text: "Hello team",
      mode: "ask",
    });
    await client1.waitAck(gMsg, "accepted");
    const turn = await client2.waitFor(
      (f) => f.type === "group.turn" && f.payload.groupId === groupId
    );
    assert.strictEqual(turn.payload.message.text, "Hello team");
    const groupDone = await client2.waitFor(
      (f) => f.type === "group.message.done" && f.payload.groupId === groupId,
      10000
    );
    assert.strictEqual(groupDone.payload.text, "Hello world");

    // group.message idempotency
    const gMsgDup = client1.send("group.message", {
      groupId,
      clientMsgId: "gmsg-1",
      text: "Hello team",
      mode: "ask",
    });
    await client1.waitAck(gMsgDup, "duplicate");

    // group.transcript now has user + assistant
    const gOpen2 = client1.send("group.open", { groupId, requestId: uuid() });
    await client1.waitAck(gOpen2, "accepted");
    const transcript2 = await client1.waitFor(
      (f) =>
        f.type === "group.transcript" &&
        f.payload.groupId === groupId &&
        f.payload.messages.length >= 2
    );
    assert.strictEqual(
      transcript2.payload.messages.find((m) => m.role === "user").text,
      "Hello team"
    );

    // remove member + host cannot be removed
    const removeHost = client1.send("group.remove_member", { groupId, userId: memberId });
    const removeHostAck = await client1.waitAck(removeHost);
    assert.strictEqual(removeHostAck.payload.detail, "host_cannot_be_removed");

    const removeMember = client1.send("group.remove_member", { groupId, userId: member2Id });
    await client1.waitAck(removeMember, "accepted");

    const removeAgain = client1.send("group.remove_member", { groupId, userId: member2Id });
    const removeAgainAck = await client1.waitAck(removeAgain);
    assert.strictEqual(removeAgainAck.payload.detail, "not_a_member");

    // task.request persists user turn and is idempotent
    const taskConvId = uuid();
    const taskReq = client1.send("task.request", {
      clientMsgId: "task-1",
      conversationId: taskConvId,
      text: "Do a thing",
      mode: "act",
    });
    await client1.waitAck(taskReq, "accepted");
    await client1.waitFor((f) => f.type === "task.accepted");
    const taskDup = client1.send("task.request", {
      clientMsgId: "task-1",
      conversationId: taskConvId,
      text: "Do a thing",
      mode: "act",
    });
    await client1.waitAck(taskDup, "duplicate");
    const taskOpen = client1.send("conversation.open", {
      conversationId: taskConvId,
      requestId: uuid(),
    });
    await client1.waitAck(taskOpen, "accepted");
    const taskTranscript = await client1.waitFor(
      (f) =>
        f.type === "conversation.transcript" && f.payload.conversationId === taskConvId
    );
    assert.ok(taskTranscript.payload.messages.some((m) => m.role === "user" && m.text === "Do a thing"));

    // conversation.delete
    const delReq = client1.send("conversation.delete", { conversationId });
    await client1.waitAck(delReq, "accepted");
    await client1.waitFor(
      (f) => f.type === "conversation.deleted" && f.payload.conversationId === conversationId
    );
    const delAgain = client1.send("conversation.delete", { conversationId });
    const delAgainAck = await client1.waitAck(delAgain);
    assert.strictEqual(delAgainAck.payload.status, "rejected");
    assert.strictEqual(delAgainAck.payload.detail, "not_found");

    // mode usage should now be >= 1
    const modeUsage = await call(
      base,
      "GET",
      `/v1/admin/tenants/${tenantId}/modes/usage`,
      adminToken
    );
    assert.strictEqual(modeUsage.status, 200);
    const used = modeUsage.json.modes.find((m) => m.id === modeId);
    assert.ok(used.usage >= 1);
    assert.ok(modeUsage.json.total >= 1);

    // filtered reads
    const tasksFiltered = await call(
      base,
      "GET",
      `/v1/admin/tenants/${tenantId}/tasks?status=completed&userId=${memberId}`,
      adminToken
    );
    assert.strictEqual(tasksFiltered.status, 200);
    assert.ok(Array.isArray(tasksFiltered.json));

    const devicesFiltered = await call(
      base,
      "GET",
      `/v1/admin/tenants/${tenantId}/devices?userId=${memberId}`,
      adminToken
    );
    assert.strictEqual(devicesFiltered.status, 200);
  } finally {
    try {
      client1?.ws.close();
      client2?.ws.close();
      await client1?.closed;
      await client2?.closed;
    } catch {
      // ignore
    }
    const closed = new Promise((resolve) => httpServer.close(resolve));
    httpServer.closeAllConnections?.();
    await closed;
    mockOllama.close();
    await query("DELETE FROM tenants WHERE id = ?", [tenantId]);
    await pool.end();
  }
});
