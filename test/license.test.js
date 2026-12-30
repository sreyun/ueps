"use strict";
const http = require("node:http");
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const lic = require("../src/license");

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");

test("UEPS community edition enforces 1 machine / 2 viewers / 2 programs", () => {
	const r = lic.verifyLicenseToken("", { keys: [publicKey] });
	assert.equal(r.edition, "community");
	assert.equal(r.limits.maxMachines, 1);
	assert.equal(r.limits.maxViewers, 2);
	assert.equal(r.limits.maxPrograms, 2);
});

test("UEPS valid Pro Ed25519 license unlocks 5 machines and unlimited viewers", () => {
	const tok = lic.signLicenseToken({
		product: "ueps",
		edition: "pro",
		plan: "pro-month",
		expires_at: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
		grace_days: 7,
	}, privateKey);
	const r = lic.verifyLicenseToken(`UEPS-LIC1.${tok}`, { keys: [publicKey] });
	assert.equal(r.edition, "pro");
	assert.equal(r.state, "valid");
	assert.equal(r.perpetual, false);
	assert.equal(r.limits.maxMachines, 5);
	assert.equal(r.limits.maxViewers, 0);
});

test("UEPS perpetual buyout token with expires_at=0 marks perpetual=true", () => {
	const tok = lic.signLicenseToken({
		product: "ueps",
		edition: "pro",
		plan: "pro-perpetual",
		expires_at: 0,
	}, privateKey);
	const r = lic.verifyLicenseToken(`UEPS-LIC1.${tok}`, { keys: [publicKey] });
	assert.equal(r.state, "valid");
	assert.equal(r.perpetual, true);
	assert.equal(lic.DEFAULT_PUBLIC_KEY, "Z7SAextubquL3yQYewhd5feMHtqg4Hs+sEChbhIE8pk=");
});

test("UEPS expired past grace downgrades cleanly to community", () => {
	const tok = lic.signLicenseToken({
		product: "ueps",
		edition: "pro",
		expires_at: "2026-01-01T00:00:00Z",
		grace_days: 7,
	}, privateKey);
	const r = lic.verifyLicenseToken(tok, { keys: [publicKey], now: new Date("2026-02-01T00:00:00Z") });
	assert.equal(r.state, "expired");
	assert.equal(r.edition, "community");
	assert.equal(r.limits.maxMachines, 1);
});

test("UEPS upgrade page complies with strict script-src self CSP and sends X-PS-Request", () => {
	const html = lic.upgradePageHtml({ status: { edition: "community", state: "unlicensed", limits: lic.COMMUNITY_LIMITS }, buyUrl: "https://store.sreyun.com/portal/products/ueps", machineId: "MC-TEST123456" });
	assert.ok(!/<script(?![^>]*src=)/i.test(html), "must not embed inline script");
	assert.ok(!/\sonclick=/i.test(html), "must not use inline onclick");
	assert.match(html, /\/upgrade\.js/);
	assert.match(html, /¥4,995/);
	assert.match(lic.upgradePageJs(), /X-PS-Request/);

	const actHtml = lic.upgradePageHtml({ status: { edition: "pro", state: "valid", perpetual: true, customer: "buyer@acme.com", serial: "UE-1", limits: lic.PRO_LIMITS }, buyUrl: "https://store.sreyun.com/portal/products/ueps", machineId: "MC-TEST123456" });
	assert.match(actHtml, /已激活 · Pro 专业版/);
	assert.match(actHtml, /id="actCode"/);
	assert.match(actHtml, /id="licFile"/);
	assert.doesNotMatch(actHtml, /¥4,995|¥999|store\.sreyun\.com|buyer@acme\.com|授权主体|id="actEmail"/);
});

test("UEPS v1.21.0 financial hardening: negative expiry, revoked key, machine binding, clock rollback, signed verify receipt", async () => {
	const now = new Date("2026-12-29T12:00:00Z");
	const nowSec = Math.floor(now.getTime() / 1000);
	const mc = "MC-UEPS-TEST001";
	const pubRaw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

	// 1. Negative expires_at rejected
	const negTok = lic.signLicenseToken({ product: "ueps", edition: "pro", issued_at: nowSec - 60, expires_at: -10 }, privateKey);
	assert.equal(lic.verifyLicenseToken(negTok, { keys: [publicKey], now }).state, "invalid");

	// 2. Revoked KID rejected
	const revTok = lic.signLicenseToken({ product: "ueps", kid: "2026-revoked", edition: "pro", issued_at: nowSec - 60, expires_at: 0 }, privateKey);
	const revRes = lic.verifyLicenseToken(revTok, { keys: [publicKey], keyEntries: [{ kid: "2026-revoked", public_key: pubRaw, status: "revoked" }], now });
	assert.equal(revRes.state, "invalid");

	// 3. Machine binding & clock rollback rejected
	const okTok = lic.signLicenseToken({ id: "UE-OK-1", product: "ueps", kid: "2026-live", edition: "pro", install_id: mc, issued_at: nowSec - 60, expires_at: 0 }, privateKey);
	assert.equal(lic.verifyLicenseToken(okTok, { keys: [publicKey], machineId: "MC-OTHER", now }).state, "invalid");
	assert.equal(lic.verifyLicenseToken(okTok, { keys: [publicKey], machineId: mc, now, hwmUnix: nowSec + 3600 }).state, "clock_tampered");

	// 4. Device token + signed verify receipt + replaced_by traversal
	let mode = "forged";
	const srv = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => { raw += c; });
		req.on("end", () => {
			const body = raw ? JSON.parse(raw) : {};
			res.setHeader("Content-Type", "application/json");
			if (req.url === "/api/v1/client/activate-code") {
				res.end(JSON.stringify({ serial: "UE-OK-1", file: `UEPS-LIC1.${okTok}`, verify_token: "lhd_ueps_dev_1" }));
				return;
			}
			if (req.url === "/api/v1/client/verify") {
				if (mode === "forged") {
					res.end(JSON.stringify({ status: "valid", server_time: nowSec, nonce: body.nonce, proof: "bad" }));
					return;
				}
				const st = body.serial === "UE-OK-1" ? "replaced" : "valid";
				const rep = body.serial === "UE-OK-1" ? "UE-OK-2" : "";
				const msg = lic.verifyReceiptMessage(body.serial, body.machine_code, st, rep, body.nonce, nowSec);
				const sig = crypto.sign(null, msg, privateKey).toString("base64url");
				res.end(JSON.stringify({ status: st, replaced_by: rep, server_time: nowSec, key_id: "2026-live", nonce: body.nonce, proof: sig }));
				return;
			}
			res.statusCode = 404;
			res.end("{}");
		});
	});
	await new Promise((r) => srv.listen(0, "127.0.0.1", r));
	try {
		const baseUrl = `http://127.0.0.1:${srv.address().port}`;
		const act = await lic.activateOnline({ activationCode: "AAAAA-BBBBB-CCCCC-DDDDD", machineId: mc, baseUrl });
		assert.equal(act.verifyToken, "lhd_ueps_dev_1");
		await assert.rejects(() => lic.verifyOnlineWithProof({ serial: "UE-OK-1", machineId: mc, bearer: act.verifyToken, baseUrl, keys: [publicKey], now }));
		mode = "replace";
		const ver = await lic.verifyOnlineWithProof({ serial: "UE-OK-1", machineId: mc, bearer: act.verifyToken, baseUrl, keys: [publicKey], now });
		assert.equal(ver.status, "valid");
	} finally {
		srv.close();
	}
});
