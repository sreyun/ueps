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
	const r = lic.verifyLicenseToken(tok, { keys: [publicKey] });
	assert.equal(r.edition, "pro");
	assert.equal(r.state, "valid");
	assert.equal(r.limits.maxMachines, 5);
	assert.equal(r.limits.maxViewers, 0);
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
