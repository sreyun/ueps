"use strict";
/**
 * LicenseHub (https://store.sreyun.com) Ed25519 商业授权校验与社区版能力收敛
 * 零第三方依赖：仅使用 Node.js 内置 node:crypto。
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");

const PRODUCT_CODE = "ueps";
const DEFAULT_HUB_URL = "https://store.sreyun.com";
const DEFAULT_PUBLIC_KEY = "Z7SAextubquL3yQYewhd5feMHtqg4Hs+sEChbhIE8pk=";
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const CLOCK_SKEW_TOLERANCE_SEC = 300;
const MAX_REPLACE_HOPS = 4;

function decodeEd25519PubKey(b64) {
	const s = String(b64 || "").trim();
	if (!s) return null;
	try {
		const raw = Buffer.from(s, "base64");
		if (raw.length !== 32) return null;
		return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
	} catch {
		return null;
	}
}

function normalizeMachineCode(mc) {
	return String(mc || "").trim().toUpperCase();
}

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
	if (v === undefined || v === null || v === "") return { date: null, invalid: false };
	if (typeof v === "number") {
		if (!Number.isFinite(v) || v < 0) return { date: null, invalid: true };
		if (v === 0) return { date: null, invalid: false };
		return { date: new Date(v < 1e12 ? v * 1000 : v), invalid: false };
	}
	if (typeof v === "string") {
		const t = v.trim();
		if (!t) return { date: null, invalid: false };
		if (/^-\d+$/.test(t)) return { date: null, invalid: true };
		if (/^\d+$/.test(t)) {
			const n = Number(t);
			return n > 0 ? { date: new Date(n < 1e12 ? n * 1000 : n), invalid: false } : { date: null, invalid: false };
		}
		if (/^\d{4}-\d{2}-\d{2}$/.test(t)) {
			const d = new Date(`${t}T23:59:59+08:00`);
			return Number.isNaN(d.getTime()) ? { date: null, invalid: true } : { date: d, invalid: false };
		}
	}
	const d = new Date(v);
	return Number.isNaN(d.getTime()) ? { date: null, invalid: true } : { date: d, invalid: false };
}

function verifySigWithEntries(keys, keyEntries, kid, bufs, sigBuf) {
	const entries = Array.isArray(keyEntries) ? keyEntries : [];
	const cleanKid = String(kid || "").trim();
	const tryKey = (k) => bufs.some((b) => {
		try { return crypto.verify(null, b, k, sigBuf); } catch { return false; }
	});
	if (cleanKid && entries.length > 0) {
		for (const e of entries) {
			if (String(e?.kid || "").trim() !== cleanKid) continue;
			if (String(e?.status || "").trim().toLowerCase() === "revoked") {
				return { ok: false, reason: "签发该 License 的密钥已被吊销，请重新获取有效 License" };
			}
			const pk = decodeEd25519PubKey(e?.public_key);
			if (pk && tryKey(pk)) return { ok: true, reason: "" };
			return { ok: false, reason: "签名无效或不是思锐云官方公钥签发的 License" };
		}
	}
	for (const k of keys) {
		if (tryKey(k)) return { ok: true, reason: "" };
	}
	for (const e of entries) {
		if (String(e?.status || "").trim().toLowerCase() === "revoked") continue;
		const pk = decodeEd25519PubKey(e?.public_key);
		if (pk && tryKey(pk)) return { ok: true, reason: "" };
	}
	return { ok: false, reason: "签名无效或不是思锐云官方公钥签发的 License" };
}

function escHtml(s) {
	return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function limitsFor(edition, claims) {
	if (edition === "enterprise") return ENTERPRISE_LIMITS;
	if (edition === "pro") {
		const m = Number(claims?.limits?.max_render_nodes || claims?.limits?.machines || claims?.limits?.max_machines);
		const p = Number(claims?.limits?.max_programs || claims?.limits?.programs);
		return Object.freeze({
			...PRO_LIMITS,
			maxMachines: Number.isFinite(m) && m > 0 ? m : PRO_LIMITS.maxMachines,
			maxPrograms: Number.isFinite(p) && p > 0 ? p : PRO_LIMITS.maxPrograms,
		});
	}
	return COMMUNITY_LIMITS;
}

function verifyLicenseToken(token, { keys = trustedPublicKeys(), keyEntries = [], machineId = "", now = new Date(), hwmUnix = 0 } = {}) {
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
	const sigRes = verifySigWithEntries(keys, keyEntries, claims.kid, [bodyBuf, payloadStrBuf], sigBuf);
	if (!sigRes.ok) return { edition: "community", state: "invalid", reason: sigRes.reason, limits: COMMUNITY_LIMITS, claims: null };
	if (claims.product && String(claims.product).toLowerCase() !== PRODUCT_CODE) {
		return { edition: "community", state: "invalid", reason: `该 License 属于其他产品（${claims.product}）`, limits: COMMUNITY_LIMITS, claims };
	}
	const boundMc = normalizeMachineCode(claims.install_id || claims.machine_code || "");
	if (boundMc && machineId && boundMc !== normalizeMachineCode(machineId)) {
		return { edition: "community", state: "invalid", reason: "该 License 绑定的机器码与本机不一致", limits: COMMUNITY_LIMITS, claims };
	}
	const nowSec = Math.floor(now.getTime() / 1000);
	const issuedAt = Number(claims.issued_at || 0);
	if ((hwmUnix > 0 && nowSec + CLOCK_SKEW_TOLERANCE_SEC < Number(hwmUnix)) ||
		(Number.isFinite(issuedAt) && issuedAt > 0 && issuedAt > nowSec + CLOCK_SKEW_TOLERANCE_SEC)) {
		return { edition: "community", state: "clock_tampered", clockTampered: true, reason: "检测到系统时钟异常回拨或偏移，已平滑回退至开源社区版，请校准服务器时间", limits: COMMUNITY_LIMITS, claims };
	}
	const rawEd = String(claims.edition || claims.plan || "pro").toLowerCase();
	const edition = rawEd.startsWith("enterprise") ? "enterprise" : rawEd.startsWith("community") || rawEd.startsWith("free") ? "community" : "pro";
	const rawExpVal = claims.expires_at !== undefined && claims.expires_at !== null && claims.expires_at !== "" ? claims.expires_at : claims.expires;
	const parsedExp = parseTime(rawExpVal);
	if (parsedExp.invalid) return { edition: "community", state: "invalid", reason: "License 到期时间字段无效", limits: COMMUNITY_LIMITS, claims };
	const perpetual = claims.perpetual === true || !parsedExp.date;
	const expiresAt = perpetual ? null : parsedExp.date;
	const graceDays = Number.isFinite(Number(claims.grace_days)) ? Math.max(0, Math.min(90, Number(claims.grace_days))) : 7;
	if (!perpetual && expiresAt) {
		const graceUntil = new Date(expiresAt.getTime() + graceDays * 86400 * 1000);
		if (now > graceUntil) {
			return { edition: "community", state: "expired", reason: `License 已于 ${expiresAt.toISOString().slice(0, 10)} 到期，已回退至开源社区版`, limits: COMMUNITY_LIMITS, claims, expiresAt: expiresAt.toISOString(), perpetual: false };
		}
		if (now > expiresAt) {
			return { edition, state: "grace", reason: `License 已到期，当前处于 ${graceDays} 天宽限期`, limits: limitsFor(edition, claims), claims, expiresAt: expiresAt.toISOString(), rightsUntil: graceUntil.toISOString(), perpetual: false };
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

function currentLicense(store, env = process.env, machineId = "") {
	if (isBypassed(env)) {
		return { edition: "pro", state: "demo", reason: "演示/测试模式已开放 Pro 额度", limits: ENTERPRISE_LIMITS, claims: null };
	}
	const saved = (store && typeof store.getSetting === "function" ? store.getSetting("license_token", "") : "") || loadEnvLicense(env);
	const now = new Date();
	const nowSec = Math.floor(now.getTime() / 1000);
	let hwm = Number(store && typeof store.getSetting === "function" ? store.getSetting("license_clock_hwm", "0") : 0) || 0;
	if (nowSec > hwm && nowSec + CLOCK_SKEW_TOLERANCE_SEC >= hwm) {
		hwm = nowSec;
		if (store && typeof store.setSetting === "function") {
			try { store.setSetting("license_clock_hwm", String(nowSec)); } catch {}
		}
	}
	return verifyLicenseToken(saved, { keys: trustedPublicKeys(env), machineId, now, hwmUnix: hwm });
}

function machineCode(seed = "") {
	const h = crypto.createHash("sha256").update(`${PRODUCT_CODE}|${seed || "default"}`).digest("hex").slice(0, 24).toUpperCase();
	return `MC-${h}`;
}

async function hubFetchJson(url, { method = "POST", body = null, bearer = "", timeoutMs = 15000 } = {}) {
	const headers = { "User-Agent": `${PRODUCT_CODE}-licclient/3` };
	if (body !== null) headers["Content-Type"] = "application/json";
	if (bearer) headers.Authorization = `Bearer ${bearer}`;
	const res = await fetch(url, {
		method,
		headers,
		body: body !== null ? JSON.stringify(body) : undefined,
		redirect: "manual",
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (res.status >= 300 && res.status < 400) {
		throw new Error(`授权服务重定向被拒绝（HTTP ${res.status}）`);
	}
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(data?.error?.message || `授权服务请求失败（HTTP ${res.status}）`);
	return data;
}

async function fetchPublicKeys(baseUrl = hubUrl()) {
	const base = (baseUrl || DEFAULT_HUB_URL).replace(/\/+$/, "");
	const data = await hubFetchJson(`${base}/api/v1/products/${PRODUCT_CODE}/public-keys`, { method: "GET" });
	return Array.isArray(data) ? data : [];
}

async function activateOnline({ email = "", password = "", totp = "", activationCode, machineId, machineName = os.hostname() || "UEPS", baseUrl = hubUrl() }) {
	const base = (baseUrl || DEFAULT_HUB_URL).replace(/\/+$/, "");
	if (!email && !password) {
		const actData = await hubFetchJson(`${base}/api/v1/client/activate-code`, {
			body: { product: PRODUCT_CODE, activation_code: activationCode, machine_code: machineId, machine_name: machineName },
		});
		if (!actData.file) throw new Error("思锐云商店未返回有效的 License 文件");
		return { serial: actData.serial || "", license: actData.file, verifyToken: String(actData.verify_token || "").trim() };
	}
	const loginData = await hubFetchJson(`${base}/api/v1/client/login`, {
		body: { email, password, totp_code: totp, label: `${PRODUCT_CODE}@${machineName}` },
	});
	if (!loginData.token) throw new Error("思锐云商店登录未返回有效令牌");
	const actData = await hubFetchJson(`${base}/api/v1/client/activate`, {
		bearer: loginData.token,
		body: { product: PRODUCT_CODE, activation_code: activationCode, machine_code: machineId, machine_name: machineName },
	});
	if (!actData.file) throw new Error("思锐云商店未返回有效的 License 文件");
	return { serial: actData.serial || "", license: actData.file, verifyToken: String(actData.verify_token || loginData.token || "").trim() };
}

function verifyReceiptMessage(serial, machineId, status, replacedBy, nonce, serverTime) {
	return Buffer.from(
		`verify|v1|${PRODUCT_CODE}|${String(serial || "").trim().toUpperCase()}|${normalizeMachineCode(machineId)}|${status}|${String(replacedBy || "").trim().toUpperCase()}|${nonce}|${Math.trunc(Number(serverTime))}`,
		"utf8"
	);
}

function verifyReceipt(res, { serial, machineId, expectedNonce, keys = trustedPublicKeys(), keyEntries = [], now = new Date() }) {
	const proof = String(res?.proof || "").trim();
	const serverTime = Number(res?.server_time || 0);
	if (!proof || !Number.isFinite(serverTime) || serverTime <= 0 || String(res?.nonce || "") !== expectedNonce) {
		throw new Error("思锐云在线校验回执签名无效或已过期");
	}
	const nowSec = Math.floor(now.getTime() / 1000);
	if (Math.abs(nowSec - serverTime) > CLOCK_SKEW_TOLERANCE_SEC) {
		throw new Error("思锐云在线校验回执时间戳偏差过大");
	}
	let sigBuf;
	try { sigBuf = Buffer.from(proof, "base64url"); } catch { throw new Error("思锐云在线校验回执签名格式错误"); }
	if (sigBuf.length !== 64) throw new Error("思锐云在线校验回执签名长度错误");
	const msg = verifyReceiptMessage(serial, machineId, String(res?.status || ""), String(res?.replaced_by || ""), expectedNonce, serverTime);
	const sigRes = verifySigWithEntries(keys, keyEntries, res?.key_id, [msg], sigBuf);
	if (!sigRes.ok) throw new Error(sigRes.reason);
}

async function verifyOnlineWithProof({ serial, machineId, bearer, baseUrl = hubUrl(), keys = trustedPublicKeys(), keyEntries = [], now = new Date() }) {
	const base = (baseUrl || DEFAULT_HUB_URL).replace(/\/+$/, "");
	if (!bearer) throw new Error("缺少设备验证令牌");
	let curSerial = String(serial || "").trim();
	for (let hop = 0; hop < MAX_REPLACE_HOPS; hop++) {
		const nonce = crypto.randomBytes(24).toString("base64url");
		const res = await hubFetchJson(`${base}/api/v1/client/verify`, {
			bearer,
			body: { product: PRODUCT_CODE, serial: curSerial, machine_code: machineId, nonce },
		});
		verifyReceipt(res, { serial: curSerial, machineId, expectedNonce: nonce, keys, keyEntries, now });
		if (res.status === "replaced" && String(res.replaced_by || "").trim()) {
			curSerial = String(res.replaced_by).trim();
			continue;
		}
		return res;
	}
	throw new Error("授权替换链条过长");
}

async function deactivateOnline({ serial, machineId, bearer, baseUrl = hubUrl() }) {
	const base = (baseUrl || DEFAULT_HUB_URL).replace(/\/+$/, "");
	if (!base || !bearer || !serial) return;
	await hubFetchJson(`${base}/api/v1/client/deactivate`, {
		bearer,
		body: { product: PRODUCT_CODE, serial, machine_code: machineId },
	});
}

function upgradeHint(featureDesc) {
	const buy = `${hubUrl() || DEFAULT_HUB_URL}/portal/products/${PRODUCT_CODE}`;
	return `${featureDesc}属于 UEPS Pro 商业版能力（¥99/月 或 ¥999/年，免登录直达微信/支付宝），请前往本机 /upgrade 一键订阅并激活（商城：${buy}）`;
}

function upgradePageHtml({ status, buyUrl, machineId }) {
	const hub = hubUrl() || DEFAULT_HUB_URL;
	const isPro = status.edition !== "community";
	const isActivated = isPro && (status.state === "valid" || status.state === "grace");
	const edMap = { pro: "Pro 专业版", enterprise: "企业版", standard: "标准版" };
	const edLabel = edMap[String(status.edition || "").toLowerCase()] || String(status.edition || "商业版").toUpperCase();
	let pillCls = "pill-comm", pillText = "开源社区版 · 免费";
	if (status.state === "demo") { pillCls = "pill-demo"; pillText = "演示模式 · Pro 能力已开放"; }
	else if (status.state === "grace") { pillCls = "pill-warn"; pillText = `已激活 · ${edLabel}（宽限期内）`; }
	else if (isActivated) { pillCls = "pill-ok"; pillText = `已激活 · ${edLabel}`; }
	else if (status.state === "expired") { pillCls = "pill-warn"; pillText = "授权已过期 · 已平滑回退社区版"; }

	const lim = status.limits || COMMUNITY_LIMITS;
	const fmtCap = (n, unit) => (n === 0 ? "不限" : `${n} ${unit}`);
	const metaHtml = (status.serial || status.perpetual || status.expiresAt)
		? `<div class="hero-meta"><span>序列号 <strong>${escHtml(status.serial || "—")}</strong></span><span>有效期 <strong>${status.perpetual ? "永久有效（买断版）" : escHtml(String(status.expiresAt || "—").slice(0, 10))}</strong></span><span>验签 <strong>✓ Ed25519 官方公钥</strong></span></div>`
		: "";
	const reasonHtml = status.reason && status.state !== "demo" ? `<div class="hero-note">${escHtml(status.reason)}</div>` : "";
	const removeBtn = (status.serial || (isPro && status.state !== "demo"))
		? '<button type="button" class="btn btn-danger-ghost" id="btnRemove">移除当前授权</button>'
		: "";
	const topStoreBtn = isActivated ? "" : `<a class="btn btn-soft btn-sm" href="${escHtml(buyUrl || `${hub}/portal/products/ueps`)}" target="_blank" rel="noopener">思锐云授权商城 ↗</a>`;
	const heroTitle = isActivated ? `已激活 · ${edLabel}` : "UEPS 像素流云渲染平台商业授权";
	const heroDesc = isActivated ? "当前实例已完成正版商业授权激活。" : "免登录直达微信 / 支付宝付款，付款后 3 秒认领获取 20 位激活码，或导出内网离线 .lic 授权文件。";
	const heroRemoveAction = isActivated && removeBtn ? `<div style="margin-top:16px">${removeBtn}</div>` : "";
	const mcDownloadBtn = isActivated ? "" : `<a class="btn btn-outline btn-sm" href="${escHtml(hub)}/portal/licenses" target="_blank" rel="noopener">去下载 .lic ↗</a>`;
	const plansHtml = isActivated ? "" : `
  <div class="sec-head">
    <div><h2>选择版本并快速下单</h2><p>点击即可免登录直达微信 / 支付宝收银台，付款完成立即签发激活码与离线 .lic 文件。</p></div>
    <a class="btn btn-outline btn-sm" href="${escHtml(hub)}/portal/products/ueps" target="_blank" rel="noopener">对比全部规格与企业定制 ↗</a>
  </div>
  <section class="plans">
    <div class="plan">
      <div class="plan-name">Pro 订阅 · 月付</div>
      <div class="plan-sub">按月灵活订阅，随时可停</div>
      <div class="price">¥99<small>/ 月</small></div>
      <ul class="feat">
        <li>最高 5 台渲染机集群调度</li>
        <li>不限观众并发会话</li>
        <li>支持 100 个 UE 应用配置</li>
      </ul>
      <a class="btn btn-outline btn-full" href="${escHtml(hub)}/portal/checkout?product=ueps&amp;plan=pro-month&amp;currency=CNY" target="_blank" rel="noopener">⚡ 直接支付</a>
    </div>
    <div class="plan rec">
      <span class="ribbon">推荐 · 省 2 个月</span>
      <div class="plan-name">Pro 订阅 · 年付</div>
      <div class="plan-sub">立省 ¥189，含企业电子发票</div>
      <div class="price">¥999<small>/ 年</small></div>
      <ul class="feat">
        <li>最高 5 台渲染机 + 不限观众并发</li>
        <li>全量多机调度与一键诊断</li>
        <li>7 天宽限期 + 在线/离线激活</li>
      </ul>
      <a class="btn btn-primary btn-full" href="${escHtml(hub)}/portal/checkout?product=ueps&amp;plan=pro-year&amp;currency=CNY" target="_blank" rel="noopener">⚡ 直接支付</a>
    </div>
    <div class="plan">
      <div class="plan-name">Pro 专业版 · 永久买断</div>
      <div class="plan-sub">按 5 年订阅费一次性买断，含 12 个月升级维护（企业定制版按需报价）</div>
      <div class="price">¥4,995<small>/ 买断</small></div>
      <ul class="feat">
        <li>至多 5 台渲染机 · 不限观众并发 · 100 应用配置</li>
        <li>永久有效 Ed25519 商业授权、多机调度与一键自检</li>
        <li>离线 .lic 断网长期稳定运行，自动开放移动端观看能力</li>
      </ul>
      <a class="btn btn-soft btn-full" href="${escHtml(hub)}/portal/checkout?product=ueps&amp;plan=pro-perpetual&amp;currency=CNY" target="_blank" rel="noopener">⚡ 直接支付</a>
    </div>
  </section>`;
	const dualOpen = isActivated
		? '<details class="card" style="margin-top:16px"><summary style="cursor:pointer;font-weight:600;font-size:14px;color:var(--muted)">更换或重新导入授权</summary><div style="margin-top:16px">'
		: '<div class="sec-head"><div><h2>激活本机授权</h2><p>支持外网 3 秒一键激活，也支持纯内网环境离线导入 .lic 授权文件（需先在 /admin/ 以管理员登录）。</p></div></div>';
	const dualClose = isActivated ? "</div></details>" : "";
	const trustHtml = isActivated ? "" : `
  <section class="trust">
    <div class="trust-item"><b>Ed25519 离线数字验签</b>签发后纯内网隔离环境稳定运行，零外网回调依赖。</div>
    <div class="trust-item"><b>更换服务器自助迁移</b>在思锐云商城一键解绑旧设备即可释放名额，30 天内支持自助换绑 3 次。</div>
    <div class="trust-item"><b>到期平滑回退不中断配置</b>订阅到期享有 7 天宽限期，超期后仅回退社区版配额，已部署项目完整保留。</div>
  </section>`;

	return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权中心 · UEPS 像素流云渲染平台</title>
<style>
:root{--bg:#f4f7fe;--card:#ffffff;--ink:#0f172a;--muted:#64748b;--line:#e2e8f0;--brand:#2563eb;--brand-dark:#1d4ed8;--ok:#059669;--warn:#d97706;--err:#dc2626;--radius:16px}
*{box-sizing:border-box}html,body{margin:0;padding:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;line-height:1.55;-webkit-font-smoothing:antialiased}
.topbar{background:#fff;border-bottom:1px solid var(--line);position:sticky;top:0;z-index:20}
.topbar-in{max-width:1120px;margin:0 auto;padding:14px 20px;display:flex;align-items:center;justify-content:space-between;gap:12px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:15px;color:var(--ink);text-decoration:none}
.brand-dot{width:30px;height:30px;border-radius:9px;background:linear-gradient(135deg,#2563eb,#0284c7);color:#fff;display:grid;place-items:center;font-weight:800;font-size:12px}
.top-acts{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.wrap{max-width:1120px;margin:0 auto;padding:28px 20px 56px}
.hero{background:linear-gradient(135deg,#0f172a 0%,#1e3a8a 60%,#2563eb 100%);color:#fff;border-radius:20px;padding:28px 30px;box-shadow:0 20px 44px -20px rgba(15,23,42,.45);margin-bottom:24px}
.pill{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;font-size:12px;font-weight:600;margin-bottom:12px}
.pill-comm{background:rgba(255,255,255,.15);color:#e2e8f0}.pill-ok{background:rgba(16,185,129,.22);color:#a7f3d0;border:1px solid rgba(16,185,129,.35)}
.pill-warn{background:rgba(245,158,11,.24);color:#fde68a;border:1px solid rgba(245,158,11,.35)}.pill-demo{background:rgba(99,102,241,.28);color:#c7d2fe}
.hero h1{margin:0 0 6px;font-size:26px;letter-spacing:-.02em}.hero p{margin:0;color:rgba(226,232,240,.88);font-size:14px}
.hero-meta{display:flex;flex-wrap:wrap;gap:18px;margin-top:16px;padding-top:16px;border-top:1px solid rgba(255,255,255,.14);font-size:13px;color:rgba(226,232,240,.82)}
.hero-meta strong{color:#fff;font-weight:600;margin-left:4px}
.hero-note{margin-top:12px;background:rgba(255,255,255,.12);border-radius:10px;padding:9px 12px;font-size:13px;color:#fef3c7}
.quota-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:18px}
.quota{background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.14);border-radius:12px;padding:11px 14px}
.quota span{display:block;font-size:11px;color:rgba(226,232,240,.75)}.quota b{display:block;font-size:15px;font-weight:700;margin-top:2px;font-variant-numeric:tabular-nums}
.sec-head{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;margin:26px 0 14px;flex-wrap:wrap}
.sec-head h2{margin:0;font-size:18px;font-weight:700}.sec-head p{margin:2px 0 0;font-size:13px;color:var(--muted)}
.plans{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}
.plan{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:20px;display:flex;flex-direction:column;position:relative;transition:transform .16s ease,box-shadow .16s ease}
.plan:hover{transform:translateY(-2px);box-shadow:0 16px 32px -18px rgba(37,99,235,.28)}
.plan.rec{border:2px solid var(--brand);box-shadow:0 18px 36px -20px rgba(37,99,235,.35)}
.ribbon{position:absolute;top:12px;right:12px;background:linear-gradient(135deg,#2563eb,#1d4ed8);color:#fff;font-size:11px;font-weight:700;padding:3px 9px;border-radius:999px}
.plan-name{font-size:15px;font-weight:700;margin:0 0 4px}.plan-sub{font-size:12px;color:var(--muted);margin:0 0 12px}
.price{font-size:26px;font-weight:800;letter-spacing:-.02em;font-variant-numeric:tabular-nums;margin:0 0 12px;color:var(--ink)}
.price small{font-size:12px;font-weight:500;color:var(--muted);margin-left:3px}
.feat{list-style:none;padding:0;margin:0 0 16px;flex:1;display:flex;flex-direction:column;gap:7px;font-size:12.5px;color:#334155}
.feat li::before{content:"✓";color:var(--ok);font-weight:700;margin-right:7px}
.dual{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;margin-top:8px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:24px;box-shadow:0 12px 28px -18px rgba(15,23,42,.1)}
.card h3{margin:0 0 6px;font-size:17px;font-weight:700;display:flex;align-items:center;gap:8px}
.step-tag{background:#eff6ff;color:var(--brand);font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px}
.muted{color:var(--muted);font-size:13px;margin:0 0 16px}
label.lbl{display:block;font-size:12px;font-weight:600;color:#334155;margin:10px 0 6px}
input,textarea{width:100%;background:#f8fafc;border:1px solid #cbd5e1;color:var(--ink);border-radius:10px;padding:11px 13px;font-size:14px;outline:none;transition:border-color .15s,box-shadow .15s}
input:focus,textarea:focus{background:#fff;border-color:var(--brand);box-shadow:0 0 0 3px rgba(37,99,235,.14)}
.code-inp{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:16px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;text-align:center}
.mc-box{display:flex;align-items:center;justify-content:space-between;gap:10px;background:#f8fafc;border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:14px}
.mc-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;font-weight:700;color:var(--ink);word-break:break-all}
.dropzone{border:1.5px dashed #93c5fd;background:#f8fbff;border-radius:12px;padding:16px;text-align:center;cursor:pointer;transition:background .15s,border-color .15s;margin-bottom:12px}
.dropzone:hover,.dropzone.drag{background:#eff6ff;border-color:var(--brand)}
.dropzone strong{display:block;font-size:13px;color:var(--brand)}.dropzone span{font-size:12px;color:var(--muted)}
.file-badge{display:none;margin-top:8px;font-size:12px;font-weight:600;color:var(--ok)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:0;border-radius:10px;padding:10px 16px;font-size:14px;font-weight:600;cursor:pointer;text-decoration:none;transition:background .15s}
.btn:disabled{opacity:.6;cursor:not-allowed}
.btn-primary{background:var(--brand);color:#fff}.btn-primary:hover{background:var(--brand-dark)}
.btn-soft{background:#eff6ff;color:var(--brand)}.btn-soft:hover{background:#dbeafe}
.btn-outline{background:#fff;color:var(--ink);border:1px solid #cbd5e1}.btn-outline:hover{background:#f8fafc}
.btn-danger-ghost{background:#fef2f2;color:var(--err);border:1px solid #fecaca}.btn-danger-ghost:hover{background:#fee2e2}
.btn-full{width:100%}.btn-sm{padding:7px 11px;font-size:12px;border-radius:8px}
.btn-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:12px}
details.legacy{margin-top:14px;border-top:1px solid var(--line);padding-top:12px}
details.legacy summary{cursor:pointer;font-size:12px;color:var(--muted);user-select:none}
.msg{margin-top:12px;font-size:13px;padding:10px 12px;border-radius:10px;display:none}
.msg.show{display:block}.msg.ok{background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0}.msg.err{background:#fef2f2;color:#991b1b;border:1px solid #fecaca}.msg.info{background:#eff6ff;color:#1e40af;border:1px solid #bfdbfe}
.trust{margin-top:24px;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.trust-item{background:#fff;border:1px solid var(--line);border-radius:12px;padding:13px 15px;font-size:12px;color:var(--muted)}
.trust-item b{display:block;color:var(--ink);font-size:13px;margin-bottom:2px}
@media(max-width:980px){.plans{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:720px){.plans,.dual,.quota-grid,.trust{grid-template-columns:1fr}}
</style></head><body>
<header class="topbar"><div class="topbar-in">
  <a class="brand" href="/admin/"><span class="brand-dot">UE</span><span>UEPS · 授权中心</span></a>
  <div class="top-acts">
    <a class="btn btn-outline btn-sm" href="/admin/">← 返回管理后台</a>
    ${topStoreBtn}
  </div>
</div></header>
<main class="wrap" id="upgradeApp"
  data-activate-url="/api/v1/license/activate"
  data-install-url="/api/v1/license"
  data-install-method="PUT"
  data-delete-url="/api/v1/license"
  data-csrf-mode="ueps"
  data-login-url="/admin/">
  <section class="hero">
    <span class="pill ${pillCls}">${pillText}</span>
    <h1>${escHtml(heroTitle)}</h1>
    <p>${escHtml(heroDesc)}</p>
    <div class="quota-grid">
      <div class="quota"><span>纳管渲染机上限</span><b>${fmtCap(lim.maxMachines, "台")}</b></div>
      <div class="quota"><span>观众并发会话上限</span><b>${fmtCap(lim.maxViewers, "路")}</b></div>
      <div class="quota"><span>UE 应用配置上限</span><b>${fmtCap(lim.maxPrograms, "个")}</b></div>
    </div>
    ${metaHtml}${reasonHtml}${heroRemoveAction}
  </section>
  ${plansHtml}
  ${dualOpen}
  <section class="dual">
    <div class="card">
      <h3><span class="step-tag">方式一 · 推荐</span> ${isActivated ? "在线更换激活密钥" : "在线一键激活"}</h3>
      <p class="muted">${isActivated ? "输入新的 20 位激活密钥即可在线校验并更换本机授权。" : "粘贴获取的 20 位激活码即可自动绑定本机并生效（无需额外密码）。"}</p>
      <label class="lbl" for="actCode">${isActivated ? "新 20 位授权激活密钥" : "20 位授权激活码"}</label>
      <input id="actCode" class="code-inp" maxlength="29" autocomplete="off" placeholder="XXXXX-XXXXX-XXXXX-XXXXX">
      <div class="btn-row">
        <button type="button" class="btn btn-primary btn-full" id="btnOnline">${isActivated ? "✓ 验证并更换密钥" : "⚡ 立即在线激活"}</button>
      </div>
      ${isActivated ? "" : `<details class="legacy">
        <summary>旧版兼容：使用授权账号邮箱 + 密码激活</summary>
        <label class="lbl" for="actEmail">授权账号邮箱</label>
        <input id="actEmail" type="email" placeholder="name@company.com">
        <label class="lbl" for="actPwd">账号密码</label>
        <input id="actPwd" type="password" placeholder="输入登录密码（不落盘）">
        <label class="lbl" for="actTotp">两步验证码（未开启可留空）</label>
        <input id="actTotp" inputmode="numeric" maxlength="6" placeholder="6 位动态码（可选）">
      </details>`}
      <div id="msgOnline" class="msg" role="status"></div>
    </div>

    <div class="card">
      <h3><span class="step-tag">方式二 · 内网适用</span> ${isActivated ? "离线更换 .lic 授权文件" : "离线 .lic 文件导入"}</h3>
      <p class="muted">${isActivated ? "复制本机机器码，上传或粘贴新的离线 .lic 授权文件即可完成替换。" : "纯内网环境请复制本机机器码，获取离线 .lic 授权文件后拖入下方即可生效。"}</p>
      <label class="lbl">本机机器码（Machine Code）</label>
      <div class="mc-box">
        <span class="mc-code" id="mcText">${escHtml(machineId)}</span>
        <div style="display:flex;gap:6px;flex-shrink:0">
          <button type="button" class="btn btn-soft btn-sm" id="btnCopyMc">复制机器码</button>
          ${mcDownloadBtn}
        </div>
      </div>
      <div class="dropzone" id="dropzone" tabindex="0" role="button" aria-label="点击或拖拽上传 .lic 授权文件">
        <strong>点击选择或拖拽 .lic 授权文件到此处</strong>
        <span>支持 .lic / .txt 文本，系统将在浏览器本地读取后交由服务端 Ed25519 离线验签</span>
        <div class="file-badge" id="fileBadge"></div>
        <input type="file" id="licFile" accept=".lic,.txt,.json,text/plain" style="display:none">
      </div>
      <label class="lbl" for="licText">或直接粘贴 License Token 内容</label>
      <textarea id="licText" rows="3" spellcheck="false" placeholder="UEPS-LIC1.eyJ..."></textarea>
      <div class="btn-row">
        <button type="button" class="btn btn-primary" id="btnOffline">✓ 验证并立即导入</button>
        ${removeBtn}
      </div>
      <div id="msgOffline" class="msg" role="status"></div>
    </div>
  </section>
  ${dualClose}
  ${trustHtml}
</main>
<script src="/upgrade.js" defer></script>
</body></html>`;
}

function upgradePageJs() {
	return `(function(){
  const root = document.getElementById('upgradeApp');
  if (!root) return;
  const cfg = {
    activateUrl: root.dataset.activateUrl,
    installUrl: root.dataset.installUrl,
    installMethod: root.dataset.installMethod || 'PUT',
    deleteUrl: root.dataset.deleteUrl,
    loginUrl: root.dataset.loginUrl || '/admin/'
  };
  function showMsg(el, type, text, withLogin) {
    if (!el) return;
    el.className = 'msg show ' + type;
    el.textContent = text;
    if (withLogin) {
      const a = document.createElement('a');
      a.href = cfg.loginUrl;
      a.textContent = ' 前往管理员登录 →';
      a.style.marginLeft = '6px';
      a.style.fontWeight = '700';
      a.style.color = 'inherit';
      el.appendChild(a);
    }
  }
  const headers = { 'Content-Type': 'application/json', 'X-PS-Request': '1' };
  const codeInp = document.getElementById('actCode');
  if (codeInp) {
    codeInp.addEventListener('input', function () {
      const raw = codeInp.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20);
      codeInp.value = raw.replace(/(.{5})(?=.)/g, '$1-');
    });
  }
  const btnCopy = document.getElementById('btnCopyMc');
  const mcText = document.getElementById('mcText');
  if (btnCopy && mcText) {
    btnCopy.addEventListener('click', async function () {
      const val = mcText.textContent.trim();
      try { await navigator.clipboard.writeText(val); } catch (_) {
        const ta = document.createElement('textarea'); ta.value = val; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
      }
      const old = btnCopy.textContent; btnCopy.textContent = '已复制 ✓';
      setTimeout(function () { btnCopy.textContent = old; }, 1600);
    });
  }
  const dz = document.getElementById('dropzone'), fileInp = document.getElementById('licFile'), licText = document.getElementById('licText'), fileBadge = document.getElementById('fileBadge');
  function loadLicFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function () {
      if (licText) licText.value = String(reader.result || '').trim();
      if (fileBadge) { fileBadge.textContent = '✓ 已读取文件：' + file.name; fileBadge.style.display = 'block'; }
    };
    reader.readAsText(file);
  }
  if (dz && fileInp) {
    dz.addEventListener('click', function () { fileInp.click(); });
    dz.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInp.click(); } });
    fileInp.addEventListener('change', function () { if (fileInp.files && fileInp.files[0]) loadLicFile(fileInp.files[0]); });
    dz.addEventListener('dragover', function (e) { e.preventDefault(); dz.classList.add('drag'); });
    dz.addEventListener('dragleave', function () { dz.classList.remove('drag'); });
    dz.addEventListener('drop', function (e) { e.preventDefault(); dz.classList.remove('drag'); if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) loadLicFile(e.dataTransfer.files[0]); });
  }
  const btnOnline = document.getElementById('btnOnline'), msgOnline = document.getElementById('msgOnline');
  if (btnOnline) {
    btnOnline.addEventListener('click', async function () {
      const code = (codeInp && codeInp.value || '').trim();
      const email = (document.getElementById('actEmail')?.value || '').trim();
      const password = document.getElementById('actPwd')?.value || '';
      const totp = (document.getElementById('actTotp')?.value || '').trim();
      if (!code) { showMsg(msgOnline, 'err', '请先输入 20 位激活码'); return; }
      btnOnline.disabled = true; showMsg(msgOnline, 'info', '正在在线验证激活密钥并校验 Ed25519 签名...');
      try {
        const r = await fetch(cfg.activateUrl, { method: 'POST', headers: headers, body: JSON.stringify({ activationCode: code, activation_code: code, email: email, password: password, totp: totp }) });
        const d = await r.json().catch(function () { return {}; });
        if (r.ok) { showMsg(msgOnline, 'ok', '✓ 商业授权激活成功！正在刷新授权状态...'); setTimeout(function () { location.reload(); }, 900); }
        else { showMsg(msgOnline, 'err', d.error || ('激活失败（HTTP ' + r.status + '），请先在 /admin/ 以管理员登录'), r.status === 401 || r.status === 403); }
      } catch (e) { showMsg(msgOnline, 'err', '网络请求失败：' + (e && e.message || e)); }
      finally { btnOnline.disabled = false; }
    });
  }
  const btnOffline = document.getElementById('btnOffline'), msgOffline = document.getElementById('msgOffline');
  if (btnOffline) {
    btnOffline.addEventListener('click', async function () {
      const raw = (licText && licText.value || '').trim();
      if (!raw) { showMsg(msgOffline, 'err', '请先拖入 .lic 授权文件或粘贴 License 内容'); return; }
      btnOffline.disabled = true; showMsg(msgOffline, 'info', '正在离线校验 Ed25519 签名并导入...');
      try {
        const r = await fetch(cfg.installUrl, { method: cfg.installMethod, headers: headers, body: JSON.stringify({ license: raw }) });
        const d = await r.json().catch(function () { return {}; });
        if (r.ok) { showMsg(msgOffline, 'ok', '✓ 离线授权验签通过并已生效！正在刷新...'); setTimeout(function () { location.reload(); }, 900); }
        else { showMsg(msgOffline, 'err', d.error || ('导入失败（HTTP ' + r.status + '），请先在 /admin/ 以管理员登录'), r.status === 401 || r.status === 403); }
      } catch (e) { showMsg(msgOffline, 'err', '网络请求失败：' + (e && e.message || e)); }
      finally { btnOffline.disabled = false; }
    });
  }
  const btnRemove = document.getElementById('btnRemove');
  if (btnRemove) {
    btnRemove.addEventListener('click', async function () {
      if (!confirm('确认移除本机商业授权？移除后将平滑回退至开源社区版，已部署配置完整保留。')) return;
      btnRemove.disabled = true;
      try {
        const r = await fetch(cfg.deleteUrl, { method: 'DELETE', headers: headers });
        const d = await r.json().catch(function () { return {}; });
        if (r.ok) { showMsg(msgOffline, 'ok', '已移除授权，正在刷新...'); setTimeout(function () { location.reload(); }, 800); }
        else { showMsg(msgOffline, 'err', d.error || ('移除失败（HTTP ' + r.status + '）'), r.status === 401 || r.status === 403); }
      } finally { btnRemove.disabled = false; }
    });
  }
})();
`;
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
	fetchPublicKeys,
	activateOnline,
	verifyReceiptMessage,
	verifyReceipt,
	verifyOnlineWithProof,
	deactivateOnline,
	upgradeHint,
	upgradePageHtml,
	upgradePageJs,
};
