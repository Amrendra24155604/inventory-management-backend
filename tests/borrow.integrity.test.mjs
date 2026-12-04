import assert from "node:assert/strict";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(backendDir, ".env") });

const { default: app } = await import(`file:///${backendDir}/app.js`);
const { User } = await import(`file:///${backendDir}/src/models/users.model.js`);
const { default: Product } = await import(`file:///${backendDir}/src/models/products.models.js`);
const { default: BorrowRequest } = await import(`file:///${backendDir}/src/models/BorrowRequest.js`);

await mongoose.connect(process.env.MONGO_URI);

const server = app.listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/auth`;

const api = async (endpoint, method = "GET", token = null, body = null) => {
  const headers = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${endpoint}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, data };
};

const signToken = (userId) =>
  jwt.sign({ _id: userId }, process.env.ACCESS_TOKEN_SECRET, { expiresIn: "1d" });

const results = [];
const runTest = async (name, fn) => {
  try {
    const details = await fn();
    results.push({ name, passed: true, details });
  } catch (err) {
    results.push({ name, passed: false, error: err.message });
    throw err;
  }
};

try {
  // Clean up any leftover test artifacts first
  await BorrowRequest.deleteMany({});
  const existingProducts = await Product.find();
  for (const p of existingProducts) {
    p.quantityAvailable = p.initialQuantity;
    await p.save();
  }
  await User.deleteMany({
    email: { $in: ["__int_a@kiit.ac.in", "__int_b@kiit.ac.in", "__int_admin@kiit.ac.in"] },
  });
  await Product.deleteMany({
    name: { $in: ["__Int_Sensor_10", "__Int_Sensor_5"] },
  });

  const [userA, userB, adminUser] = await User.create([
    { username: "__int_user_a", email: "__int_a@kiit.ac.in", password: "Password123!", role: "user", isEmailVerified: true },
    { username: "__int_user_b", email: "__int_b@kiit.ac.in", password: "Password123!", role: "user", isEmailVerified: true },
    { username: "__int_admin_u", email: "__int_admin@kiit.ac.in", password: "Password123!", role: "admin", isEmailVerified: true },
  ]);

  const tokenA = signToken(userA._id);
  const tokenB = signToken(userB._id);
  const tokenAdmin = signToken(adminUser._id);

  const [p10, p5] = await Product.create([
    { name: "__Int_Sensor_10", variant: "v1", initialQuantity: 10, quantityAvailable: 10 },
    { name: "__Int_Sensor_5", variant: "HC-SR04", initialQuantity: 5, quantityAvailable: 5 },
  ]);

  // TEST 1: Concurrent overselling (initial 5, Req A=4, Req B=4)
  await runTest("TEST 1: Concurrent overselling", async () => {
    const [reqA, reqB] = await Promise.all([
      api("/borrow", "POST", tokenA, { items: [{ product: p5._id, quantityRequested: 4 }], purpose: "T1-A" }),
      api("/borrow", "POST", tokenB, { items: [{ product: p5._id, quantityRequested: 4 }], purpose: "T1-B" }),
    ]);
    const [appA, appB] = await Promise.all([
      api(`/borrow/${reqA.data.data._id}/approve`, "PATCH", tokenAdmin),
      api(`/borrow/${reqB.data.data._id}/approve`, "PATCH", tokenAdmin),
    ]);
    const statuses = [appA.status, appB.status].sort();
    assert.deepEqual(statuses, [200, 409], `Expected [200, 409], got ${statuses}`);
    const updatedP5 = await Product.findById(p5._id);
    assert.equal(updatedP5.quantityAvailable, 1);
    const approvedReqs = await BorrowRequest.find({
      _id: { $in: [reqA.data.data._id, reqB.data.data._id] },
      status: "approved",
    });
    assert.equal(approvedReqs.length, 1);
    return { statuses, finalAvailable: updatedP5.quantityAvailable };
  });

  // Reset p5
  await Product.findByIdAndUpdate(p5._id, { quantityAvailable: 5 });

  // TEST 2: Delete approved borrow restores full stock
  await runTest("TEST 2: Delete approved borrow", async () => {
    const req = await api("/borrow", "POST", tokenA, {
      items: [{ product: p10._id, quantityRequested: 3 }],
      purpose: "T2",
    });
    const reqId = req.data.data._id;
    const appRes = await api(`/borrow/${reqId}/approve`, "PATCH", tokenAdmin);
    assert.equal(appRes.status, 200);
    assert.equal((await Product.findById(p10._id)).quantityAvailable, 7);

    // Also verify concurrent double-delete only restores once
    const [del1, del2] = await Promise.all([
      api(`/borrow/${reqId}`, "DELETE", tokenAdmin),
      api(`/borrow/${reqId}`, "DELETE", tokenAdmin),
    ]);
    assert.deepEqual([del1.status, del2.status].sort(), [200, 404]);
    const finalP10 = await Product.findById(p10._id);
    assert.equal(finalP10.quantityAvailable, 10);
    return { finalAvailable: finalP10.quantityAvailable, deleteStatuses: [del1.status, del2.status] };
  });

  // TEST 3: Delete partially returned borrow restores only outstanding (5 - 2 = 3)
  await runTest("TEST 3: Delete partially returned borrow", async () => {
    const req = await api("/borrow", "POST", tokenA, {
      items: [{ product: p10._id, quantityRequested: 5 }],
      purpose: "T3",
    });
    const reqId = req.data.data._id;
    await api(`/borrow/${reqId}/approve`, "PATCH", tokenAdmin);
    assert.equal((await Product.findById(p10._id)).quantityAvailable, 5);

    await api(`/${reqId}/return`, "PATCH", tokenA, {
      items: [{ product: p10._id, quantityReturned: 2, condition: "good" }],
    });
    const retApp = await api(`/${reqId}/return/approve`, "PATCH", tokenAdmin);
    assert.equal(retApp.status, 200);
    assert.equal((await Product.findById(p10._id)).quantityAvailable, 7);

    const delRes = await api(`/borrow/${reqId}`, "DELETE", tokenAdmin);
    assert.equal(delRes.status, 200);
    const finalP10 = await Product.findById(p10._id);
    assert.equal(finalP10.quantityAvailable, 10);
    return { finalAvailable: finalP10.quantityAvailable };
  });

  // TEST 4, 5, 6: Unauthorized / Non-admin decline & hold
  await runTest("TEST 4-6: Auth & Admin checks on decline and hold", async () => {
    const req = await api("/borrow", "POST", tokenA, {
      items: [{ product: p10._id, quantityRequested: 1 }],
      purpose: "T4-6",
    });
    const reqId = req.data.data._id;

    const unauthDecline = await api(`/borrow/${reqId}/decline`, "PATCH", null);
    assert.equal(unauthDecline.status, 401);

    const userDecline = await api(`/borrow/${reqId}/decline`, "PATCH", tokenA);
    assert.equal(userDecline.status, 403);

    const unauthHold = await api(`/borrow/${reqId}/hold`, "PATCH", null);
    assert.equal(unauthHold.status, 401);

    const userHold = await api(`/borrow/${reqId}/hold`, "PATCH", tokenA);
    assert.equal(userHold.status, 403);

    const adminHold = await api(`/borrow/${reqId}/hold`, "PATCH", tokenAdmin);
    assert.equal(adminHold.status, 200);

    const adminDecline = await api(`/borrow/${reqId}/decline`, "PATCH", tokenAdmin);
    assert.equal(adminDecline.status, 200);

    return {
      unauthDecline: unauthDecline.status,
      userDecline: userDecline.status,
      unauthHold: unauthHold.status,
      userHold: userHold.status,
      adminHold: adminHold.status,
      adminDecline: adminDecline.status,
    };
  });

  // TEST 7: Over-return rejected with 400 and no DB changes
  await runTest("TEST 7: Over-return rejected (400) & no DB changes", async () => {
    const req = await api("/borrow", "POST", tokenA, {
      items: [{ product: p5._id, quantityRequested: 2 }],
      purpose: "T7",
    });
    const reqId = req.data.data._id;
    await api(`/borrow/${reqId}/approve`, "PATCH", tokenAdmin);

    const overRes = await api(`/${reqId}/return`, "PATCH", tokenA, {
      items: [{ product: p5._id, quantityReturned: 5, condition: "good" }],
    });
    assert.equal(overRes.status, 400);

    const zeroRes = await api(`/${reqId}/return`, "PATCH", tokenA, {
      items: [{ product: p5._id, quantityReturned: 0, condition: "good" }],
    });
    assert.equal(zeroRes.status, 400);

    const floatRes = await api(`/${reqId}/return`, "PATCH", tokenA, {
      items: [{ product: p5._id, quantityReturned: 1.5, condition: "good" }],
    });
    assert.equal(floatRes.status, 400);

    const doc = await BorrowRequest.findById(reqId);
    assert.equal(doc.returnStatus, "none");
    assert.equal(doc.items[0].pendingReturn, 0);

    // Clean up stock via direct return
    await api(`/borrow/${reqId}/return/direct`, "PATCH", tokenAdmin);
    assert.equal((await Product.findById(p5._id)).quantityAvailable, 5);
    return { overStatus: overRes.status, zeroStatus: zeroRes.status, floatStatus: floatRes.status };
  });

  // TEST 8: Duplicate concurrent return approval restores stock exactly once
  await runTest("TEST 8: Duplicate concurrent return approval", async () => {
    const req = await api("/borrow", "POST", tokenA, {
      items: [{ product: p10._id, quantityRequested: 4 }],
      purpose: "T8",
    });
    const reqId = req.data.data._id;
    await api(`/borrow/${reqId}/approve`, "PATCH", tokenAdmin);
    assert.equal((await Product.findById(p10._id)).quantityAvailable, 6);

    await api(`/${reqId}/return`, "PATCH", tokenA, {
      items: [{ product: p10._id, quantityReturned: 2, condition: "good" }],
    });

    const [r1, r2] = await Promise.all([
      api(`/${reqId}/return/approve`, "PATCH", tokenAdmin),
      api(`/${reqId}/return/approve`, "PATCH", tokenAdmin),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 400]);

    const updatedP10 = await Product.findById(p10._id);
    const updatedDoc = await BorrowRequest.findById(reqId);
    assert.equal(updatedP10.quantityAvailable, 8);
    assert.equal(updatedDoc.items[0].quantityReturned, 2);
    assert.equal(updatedDoc.returnStatus, "partial");

    await api(`/borrow/${reqId}/return/direct`, "PATCH", tokenAdmin);
    assert.equal((await Product.findById(p10._id)).quantityAvailable, 10);
    return { statuses: [r1.status, r2.status], availableAfterPartial: updatedP10.quantityAvailable };
  });

  // TEST 9: Multi-product rollback when one product lacks stock
  await runTest("TEST 9: Multi-product approval rollback", async () => {
    // p10 has 10 avail, p5 has 5 avail. Request 3 of p10 and 6 of p5 (bypassing create check via DB or concurrent deduction)
    const multiReq = await BorrowRequest.create({
      user: userA._id,
      items: [
        { product: p10._id, quantityRequested: 3 },
        { product: p5._id, quantityRequested: 6 },
      ],
      purpose: "T9",
      status: "pending",
    });

    const appRes = await api(`/borrow/${multiReq._id}/approve`, "PATCH", tokenAdmin);
    assert.equal(appRes.status, 409);

    const afterP10 = await Product.findById(p10._id);
    const afterP5 = await Product.findById(p5._id);
    const afterReq = await BorrowRequest.findById(multiReq._id);
    assert.equal(afterP10.quantityAvailable, 10, "p10 deduction must roll back");
    assert.equal(afterP5.quantityAvailable, 5, "p5 must remain untouched");
    assert.equal(afterReq.status, "pending", "borrow request must remain pending");
    return { status: appRes.status, p10Avail: afterP10.quantityAvailable, p5Avail: afterP5.quantityAvailable, reqStatus: afterReq.status };
  });
} finally {
  // Final DB cleanup
  await BorrowRequest.deleteMany({});
  await User.deleteMany({
    email: { $in: ["__int_a@kiit.ac.in", "__int_b@kiit.ac.in", "__int_admin@kiit.ac.in"] },
  });
  await Product.deleteMany({
    name: { $in: ["__Int_Sensor_10", "__Int_Sensor_5"] },
  });
  const remaining = await Product.find();
  for (const p of remaining) {
    p.quantityAvailable = p.initialQuantity;
    await p.save();
  }
  server.close();
  await mongoose.disconnect();
}

console.log(JSON.stringify({ allPassed: results.every((r) => r.passed), results }, null, 2));
