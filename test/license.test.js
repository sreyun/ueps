"use strict";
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

	const actHtml = lic.upgradePageHtml({ status: { edition: "pro", state: "valid", perpetual: true, customer: "Acme", serial: "UE-1", limits: lic.PRO_LIMITS }, buyUrl: "https://store.sreyun.com/portal/products/ueps", machineId: "MC-TEST123456" });
	assert.match(actHtml, /已激活 · Pro 专业版/);
	assert.doesNotMatch(actHtml, /¥4,995|¥999|store\.sreyun\.com/);
});
