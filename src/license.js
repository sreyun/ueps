"use strict";
/**
 * LicenseHub (https://store.sreyun.com) Ed25519 商业授权校验与社区版能力收敛
 * 零第三方依赖：仅使用 Node.js 内置 node:crypto。
 */
const crypto = require("node:crypto");
const fs = require("node:fs");

const PRODUCT_CODE = "ueps";
const DEFAULT_HUB_URL = "https://store.sreyun.com";
const DEFAULT_PUBLIC_KEY = "neuCnGDwyz27+rC5THk0LS3/sTPoGfCXX4HI62GHiMo=";
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const COMMUNITY_LIMITS = Object.freeze({
	maxMachines: 1,
	maxViewers: 2,
	maxPrograms: 2,
});

const PRO_LIMITS = Object.freeze({
	maxMachines: 5,
	maxViewers: 0, // 0 = 不限
	maxPrograms: 100,
});

const ENTERPRISE_LIMITS = Object.freeze({
	maxMachines: 0,
	maxViewers: 0,
	maxPrograms: 0,
});

function parsePublicKeys(rawList) {
	const keys = [];
	for (const item of rawList) {
		const s = String(item || "").trim();
		if (!s) continue;
		try {
			const raw = Buffer.from(s, "base64");
			if (raw.length !== 32) continue;
			keys.push(crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" }));
		} catch {}
	}
	return keys;
}

function trustedPublicKeys(env = process.env) {
	const custom = String(env.UEPS_LICENSE_PUBLIC_KEY || env.PS_LICENSE_PUBLIC_KEY || "").trim();
	return parsePublicKeys(custom ? custom.split(",") : [DEFAULT_PUBLIC_KEY]);
}

function hubUrl(env = process.env) {
	const v = String(env.UEPS_LICENSEHUB_URL || env.PS_LICENSEHUB_URL || DEFAULT_HUB_URL).trim();
	return v.toLowerCase() === "off" ? "" : v.replace(/\/+$/, "");
}

function loadEnvLicense(env = process.env) {
	const inline = String(env.UEPS_LICENSE || env.PS_LICENSE || "").trim();
	if (inline) return inline;
	const file = String(env.UEPS_LICENSE_FILE || env.PS_LICENSE_FILE || "").trim();
	if (file) {
		try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; }
	}
	return "";
}

function parseTime(v) {
	if (!v) return null;
	if (typeof v === "number" && Number.isFinite(v) && v > 0) return new Date(v < 1e12 ? v * 1000 : v);
	if (typeof v === "string" && /^\d+$/.test(v.trim())) {
		const n = Number(v.trim());
		return n > 0 ? new Date(n < 1e12 ? n * 1000 : n) : null;
	}
	if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.trim())) {
		const d = new Date(`${v.trim()}T23:59:59+08:00`);
		return Number.isNaN(d.getTime()) ? null : d;
	}
	const d = new Date(v);
	return Number.isNaN(d.getTime()) ? null : d;
}

function limitsFor(edition, claims) {
	if (edition === "enterprise") return ENTERPRISE_LIMITS;
	if (edition === "pro") {
		const m = Number(claims?.limits?.max_render_nodes || claims?.limits?.machines || claims?.limits?.max_machines);
		return Number.isFinite(m) && m > 0 ? Object.freeze({ ...PRO_LIMITS, maxMachines: m }) : PRO_LIMITS;
	}
	return COMMUNITY_LIMITS;
}

function verifyLicenseToken(token, { keys = trustedPublicKeys(), now = new Date() } = {}) {
	const clean = String(token || "").replace(/\s+/g, "");
	if (!clean) return { edition: "community", state: "unlicensed", reason: "", limits: COMMUNITY_LIMITS, claims: null };
	let parts = clean.split(".");
	if (parts.length === 3 && /^[A-Z0-9_-]+-LIC\d+$/i.test(parts[0])) parts = parts.slice(1);
	if (parts.length !== 2) return { edition: "community", state: "invalid", reason: "License 格式无效", limits: COMMUNITY_LIMITS, claims: null };
	let bodyBuf, sigBuf, claims;
	try {
		bodyBuf = Buffer.from(parts[0], "base64url");
		sigBuf = Buffer.from(parts[1], "base64url");
		claims = JSON.parse(bodyBuf.toString("utf8"));
	} catch {
		return { edition: "community", state: "invalid", reason: "License 内容解析失败", limits: COMMUNITY_LIMITS, claims: null };
	}
	if (!claims || typeof claims !== "object" || sigBuf.length !== 64) {
		return { edition: "community", state: "invalid", reason: "License 签名无效", limits: COMMUNITY_LIMITS, claims: null };
	}
	const payloadStrBuf = Buffer.from(parts[0], "utf8");
	const verified = keys.some((k) => {
		try { return crypto.verify(null, bodyBuf, k, sigBuf) || crypto.verify(null, payloadStrBuf, k, sigBuf); } catch { return false; }
	});
	if (!verified) return { edition: "community", state: "invalid", reason: "签名无效或不是思锐云官方公钥签发的 License", limits: COMMUNITY_LIMITS, claims: null };
	if (claims.product && String(claims.product).toLowerCase() !== PRODUCT_CODE) {
		return { edition: "community", state: "invalid", reason: `该 License 属于其他产品（${claims.product}）`, limits: COMMUNITY_LIMITS, claims };
	}
	const rawEd = String(claims.edition || claims.plan || "pro").toLowerCase();
	const edition = rawEd.startsWith("enterprise") ? "enterprise" : rawEd.startsWith("community") || rawEd.startsWith("free") ? "community" : "pro";
	const perpetual = claims.perpetual === true;
	const expiresAt = perpetual ? null : parseTime(claims.expires_at || claims.expires);
	const graceDays = Number.isFinite(Number(claims.grace_days)) ? Math.max(0, Math.min(90, Number(claims.grace_days))) : 7;
	if (!perpetual && expiresAt) {
		const graceUntil = new Date(expiresAt.getTime() + graceDays * 86400 * 1000);
		if (now > graceUntil) {
			return { edition: "community", state: "expired", reason: `License 已于 ${expiresAt.toISOString().slice(0, 10)} 到期，已回退至开源社区版`, limits: COMMUNITY_LIMITS, claims, expiresAt: expiresAt.toISOString() };
		}
		if (now > expiresAt) {
			return { edition, state: "grace", reason: `License 已到期，当前处于 ${graceDays} 天宽限期`, limits: limitsFor(edition, claims), claims, expiresAt: expiresAt.toISOString(), rightsUntil: graceUntil.toISOString() };
		}
	}
	return { edition, state: "valid", reason: "", limits: limitsFor(edition, claims), claims, expiresAt: expiresAt ? expiresAt.toISOString() : null, perpetual };
}

function signLicenseToken(claims, privateKey) {
	const body = Buffer.from(JSON.stringify(claims), "utf8");
	const sig = crypto.sign(null, body, privateKey);
	return `${body.toString("base64url")}.${sig.toString("base64url")}`;
}

function isBypassed(env = process.env) {
	if (env.UEPS_LICENSE_ENFORCE === "1") return false;
	if (env.PS_DEMO === "1" || env.PS_DEMO === "true" || env.UEPS_DEMO === "1") return true;
	if (env.NODE_TEST_CONTEXT || env.NODE_ENV === "test") return true;
	return false;
}

function currentLicense(store, env = process.env) {
	if (isBypassed(env)) {
		return { edition: "pro", state: "demo", reason: "演示/测试模式已开放 Pro 额度", limits: ENTERPRISE_LIMITS, claims: null };
	}
	const saved = (store && typeof store.getSetting === "function" ? store.getSetting("license_token", "") : "") || loadEnvLicense(env);
	return verifyLicenseToken(saved, { keys: trustedPublicKeys(env) });
}

function machineCode(seed = "") {
	const h = crypto.createHash("sha256").update(`${PRODUCT_CODE}|${seed || "default"}`).digest("hex").slice(0, 24).toUpperCase();
	return `MC-${h}`;
}

async function activateOnline({ email, password, totp = "", activationCode, machineId, machineName = "UEPS", baseUrl = hubUrl() }) {
	const base = (baseUrl || DEFAULT_HUB_URL).replace(/\/+$/, "");
	const loginRes = await fetch(`${base}/api/v1/client/login`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "User-Agent": `${PRODUCT_CODE}-licclient/1` },
		body: JSON.stringify({ email, password, totp_code: totp, label: `${PRODUCT_CODE}@${machineName}` }),
	});
	const loginData = await loginRes.json().catch(() => ({}));
	if (!loginRes.ok || !loginData.token) throw new Error(loginData?.error?.message || `商店登录失败（HTTP ${loginRes.status}）`);
	const actRes = await fetch(`${base}/api/v1/client/activate`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "User-Agent": `${PRODUCT_CODE}-licclient/1`, Authorization: `Bearer ${loginData.token}` },
		body: JSON.stringify({ product: PRODUCT_CODE, activation_code: activationCode, machine_code: machineId, machine_name: machineName }),
	});
	const actData = await actRes.json().catch(() => ({}));
	if (!actRes.ok || !actData.file) throw new Error(actData?.error?.message || `在线激活失败（HTTP ${actRes.status}）`);
	return { serial: actData.serial || "", license: actData.file };
}

function upgradeHint(featureDesc) {
	const buy = `${hubUrl() || DEFAULT_HUB_URL}/products/${PRODUCT_CODE}#plans`;
	return `${featureDesc}属于 UEPS Pro 订阅版能力（¥99/月 或 ¥999/年，支持微信/支付宝），请前往 ${buy} 扫码订阅后在本机 /upgrade 页面一键激活`;
}

function upgradePageHtml({ status, buyUrl, machineId }) {
	const isPro = status.edition !== "community";
	const badge = isPro ? `当前版本：${status.edition.toUpperCase()}（有效）` : "当前版本：开源社区版（免费）";
	return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>UEPS Pro 升级与激活</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;background:#0b1020;color:#e8eefc;margin:0;padding:32px 16px}
.wrap{max-width:760px;margin:0 auto}.card{background:#131b31;border:1px solid #243152;border-radius:14px;padding:24px;margin-bottom:18px}
h1{font-size:24px;margin:0 0 8px}h2{font-size:16px;margin:0 0 12px}.muted{color:#94a7cf;font-size:13px;line-height:1.6}
.pill{display:inline-block;padding:4px 12px;border-radius:999px;font-size:12px;background:${isPro ? "#113b2d;color:#6ee7b7" : "#1c2b4f;color:#93c5fd"};margin-bottom:14px}
.price{font-size:28px;font-weight:700;color:#60a5fa;margin:8px 0}.btn{display:inline-block;background:#2563eb;color:#fff;text-decoration:none;border:0;border-radius:8px;padding:10px 18px;font-size:14px;font-weight:600;cursor:pointer}
.btn.sec{background:#1e293b}input,textarea{width:100%;box-sizing:border-box;background:#0b1224;border:1px solid #2c3c63;color:#e8eefc;border-radius:8px;padding:10px;margin:6px 0 12px;font-size:13px}
ul{padding-left:18px;margin:8px 0 16px;color:#c7d6f5;font-size:13px;line-height:1.8}.msg{margin-top:10px;font-size:13px}
</style></head><body><div class="wrap">
<div class="card"><span class="pill">${badge}</span><h1>升级 UEPS Pro</h1>
<p class="price">¥99 <span style="font-size:14px;font-weight:400;color:#94a7cf">/ 月 · 年付仅 ¥999（支持微信支付 / 支付宝）</span></p>
<ul><li>解除社区版 1 台渲染机 / 2 路观众并发 / 2 个程序上限（Pro 支持至多 <strong>5 台渲染机 + 不限观众并发</strong>）</li><li>支持多机智能调度、一键部署自检与商业使用授权</li><li>到期不中断已部署配置，平滑回退社区版</li></ul>
<a class="btn" href="${buyUrl}" target="_blank" rel="noopener">微信 / 支付宝立即购买激活码 ↗</a>
<a class="btn sec" href="/admin/" style="margin-left:8px">返回管理后台</a></div>
<div class="card"><h2>方式一：10 秒一键在线激活（推荐）</h2>
<input id="email" placeholder="思锐云商店账号邮箱"><input id="pwd" type="password" placeholder="思锐云商店密码">
<input id="code" placeholder="购买获得的激活码">
<button class="btn" onclick="actOnline()">一键在线激活</button><div id="m1" class="msg"></div></div>
<div class="card"><h2>方式二：离线粘贴 License 激活</h2>
<p class="muted">本机安装标识：<code>${machineId}</code></p>
<textarea id="lic" rows="4" placeholder="粘贴 License Token..."></textarea>
<button class="btn" onclick="actPaste()">立即生效</button><div id="m2" class="msg"></div></div>
</div><script>
async function actOnline(){const m=document.getElementById('m1');m.textContent='正在激活...';
const r=await fetch('/api/v1/license/activate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:email.value,password:pwd.value,activationCode:code.value})});
const d=await r.json().catch(()=>({}));m.textContent=r.ok?'激活成功！正在刷新...':(d.error||'激活失败，请先在 /admin/ 以管理员登录');if(r.ok)setTimeout(()=>location.reload(),900);}
async function actPaste(){const m=document.getElementById('m2');m.textContent='正在校验...';
const r=await fetch('/api/v1/license',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({license:lic.value})});
const d=await r.json().catch(()=>({}));m.textContent=r.ok?'激活成功！正在刷新...':(d.error||'激活失败，请先在 /admin/ 以管理员登录');if(r.ok)setTimeout(()=>location.reload(),900);}
</script></body></html>`;
}

module.exports = {
	PRODUCT_CODE,
	DEFAULT_HUB_URL,
	DEFAULT_PUBLIC_KEY,
	COMMUNITY_LIMITS,
	PRO_LIMITS,
	ENTERPRISE_LIMITS,
	trustedPublicKeys,
	hubUrl,
	verifyLicenseToken,
	signLicenseToken,
	currentLicense,
	machineCode,
	activateOnline,
	upgradeHint,
	upgradePageHtml,
};
