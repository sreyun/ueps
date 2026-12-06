"use strict";
/**
 * 部署自检：在平台本机检查对外访问链路，找出客户现场最常见的部署问题。
 *   - 对外访问地址是否填写、能否打开、证书是否受信任
 *   - 观众拿到的每个 TURN 地址能否完成 STUN 握手；识别"经过 HTTP 反向代理，TURN 被回 400"
 *   - 内置 TURN 是否运行、中继地址是否合理、渲染机 / 程序是否就绪、管理端是否对公网开放
 * 注意：服务器访问自己的公网地址走的是本机回环（不经过外部防火墙），外网连通性由管理端页面在浏览器中再测一次。
 */
const net = require("net");
const tls = require("tls");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { buildIceServers, normalizeServers } = require("../lib/turn-tcp.js");
const { isPrivateIp } = require("./util.js");

const TIMEOUT = 5000;

/** 解析 http(s)://host[:port] → { host, port, secure, origin } */
function parseBase(url) {
	try {
		const u = new URL(url);
		if (!/^https?:$/.test(u.protocol)) return null;
		const secure = u.protocol === "https:";
		return { host: u.hostname.replace(/^\[|\]$/g, ""), hostRaw: u.hostname, port: +(u.port || (secure ? 443 : 80)), secure, origin: u.origin };
	} catch {
		return null;
	}
}

/** turn:host:port?transport=tcp / turns:host:port → { tls, host, port, transport } */
function parseTurnUrl(u) {
	const m = /^(turns?):(\[[^\]]+\]|[^:?]+)(?::(\d+))?(?:\?transport=(\w+))?$/i.exec(String(u).trim());
	if (!m) return null;
	const secure = m[1].toLowerCase() === "turns";
	return { tls: secure, host: m[2].replace(/^\[|\]$/g, ""), port: +(m[3] || (secure ? 5349 : 3478)), transport: (m[4] || (secure ? "tcp" : "udp")).toLowerCase() };
}

function stunBindingRequest() {
	const b = Buffer.alloc(20);
	b.writeUInt16BE(0x0001, 0);
	b.writeUInt32BE(0x2112a442, 4);
	crypto.randomBytes(12).copy(b, 8);
	return b;
}

/**
 * 向 TURN 地址发 STUN Binding 请求（TCP 或 TLS，不带 ALPN——与浏览器的 TURN 客户端一致）。
 * 返回 { ok, kind: "stun" | "http" | "refused" | "timeout" | "tls" | "error" | "udp", detail }
 */
function stunProbe(turnUrl, { timeout = TIMEOUT } = {}) {
	const t = parseTurnUrl(turnUrl);
	if (!t) return Promise.resolve({ ok: false, kind: "error", detail: "地址格式不正确" });
	if (t.transport !== "tcp") return Promise.resolve({ ok: null, kind: "udp", detail: "UDP 地址不在这里检测" });
	return new Promise((resolve) => {
		let done = false;
		let sock;
		const finish = (r) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				sock?.destroy();
			} catch {}
			resolve(r);
		};
		const timer = setTimeout(() => finish({ ok: false, kind: "timeout", detail: "连接超时" }), timeout);
		const onConnect = () => sock.write(stunBindingRequest());
		const opts = { host: t.host, port: t.port };
		sock = t.tls ? tls.connect({ ...opts, servername: net.isIP(t.host) ? undefined : t.host, rejectUnauthorized: false }, onConnect) : net.connect(opts, onConnect);
		let buf = Buffer.alloc(0);
		sock.on("data", (d) => {
			buf = Buffer.concat([buf, d]);
			if (buf.length < 2) return;
			const type = buf.readUInt16BE(0);
			if (type === 0x0101 || type === 0x0111) return finish({ ok: true, kind: "stun", detail: "TURN 正常响应" });
			if (/^HTTP\//.test(buf.subarray(0, 5).toString("latin1"))) {
				const line = buf.toString("latin1").split("\r\n")[0].slice(0, 60);
				return finish({ ok: false, kind: "http", detail: `收到 HTTP 响应（${line}）：该端口是 HTTP 反向代理，TURN 无法通过` });
			}
			finish({ ok: false, kind: "error", detail: "收到无法识别的响应" });
		});
		sock.on("error", (e) => {
			if (e.code === "ECONNREFUSED") finish({ ok: false, kind: "refused", detail: "连接被拒绝（端口未监听）" });
			else if (e.code === "ENOTFOUND" || e.code === "EAI_AGAIN") finish({ ok: false, kind: "error", detail: "域名无法解析" });
			else if (/SSL|TLS|certificate|handshake/i.test(e.message)) finish({ ok: false, kind: "tls", detail: `TLS 握手失败：${e.message.slice(0, 80)}` });
			else finish({ ok: false, kind: "error", detail: e.message.slice(0, 100) });
		});
		sock.on("end", () => finish({ ok: false, kind: "error", detail: "连接被对方关闭" }));
	});
}

/** GET url（自签名证书也接受），同时判断证书是否受信任 */
function fetchCheck(url, { timeout = TIMEOUT } = {}) {
	return new Promise((resolve) => {
		const u = new URL(url);
		const mod = u.protocol === "https:" ? https : http;
		const once = (strict) =>
			new Promise((res) => {
				const req = mod.get(u, { timeout, rejectUnauthorized: strict, headers: { "User-Agent": "ps-platform-selfcheck" } }, (r) => {
					let body = "";
					r.setEncoding("utf8");
					r.on("data", (c) => body.length < 4096 && (body += c));
					r.on("end", () => res({ status: r.statusCode, body }));
				});
				req.on("timeout", () => req.destroy(Object.assign(new Error("连接超时"), { code: "ETIMEDOUT" })));
				req.on("error", (e) => res({ error: e }));
			});
		(async () => {
			const loose = await once(false);
			if (loose.error) return resolve({ ok: false, detail: loose.error.code === "ETIMEDOUT" ? "连接超时" : loose.error.code === "ECONNREFUSED" ? "连接被拒绝" : loose.error.code === "ENOTFOUND" ? "域名无法解析" : loose.error.message.slice(0, 100) });
			let certOk = null;
			if (u.protocol === "https:") certOk = !(await once(true)).error;
			let json = null;
			try {
				json = JSON.parse(loose.body);
			} catch {}
			resolve({ ok: loose.status === 200 && json?.status === "ok", status: loose.status, certOk });
		})();
	});
}

const item = (id, label, status, detail, extra = {}) => ({ id, label, status, detail, ...extra });

/**
 * 运行全部服务器端检查。ctx：{ settings, config, agents, scheduler, store, turnStats }
 * 返回 { checks, base, ice }：ice 为观众从对外访问地址拿到的 ICE 配置（短期凭据），供浏览器端再测一次。
 */
async function runDiagnostics(ctx) {
	const { settings, config, agents, store, turnStats } = ctx;
	const s = settings.get();
	const checks = [];
	const base = parseBase(s.publicBaseUrl || "");

	// 1) 对外访问地址
	if (!base) checks.push(item("publicUrl", "对外访问地址", "bad", "未填写：播放地址、嵌入代码与 TURN 地址都依赖它", { fix: "publicUrl" }));
	else {
		const r = await fetchCheck(`${base.origin}/healthz`);
		if (!r.ok) checks.push(item("publicUrl", "对外访问地址", "bad", r.status ? `${base.origin} 返回 HTTP ${r.status}，不是本平台的观众入口` : `${base.origin} 无法访问：${r.detail}`, { fix: "publicUrl" }));
		else if (r.certOk === false) checks.push(item("publicUrl", "对外访问地址", "warn", `${base.origin} 可访问，但证书不受信任：浏览器会提示风险，turns: 不可用，https 业务系统嵌入可能失败`));
		else checks.push(item("publicUrl", "对外访问地址", "ok", `${base.origin} 可访问${base.secure ? "，证书有效" : "（http）"}`));
	}

	// 2) 内置 TURN
	const builtin = !!config.turn.builtin.enable;
	if (builtin) checks.push(turnStats ? item("turnBuiltin", "内置 TURN", "ok", `运行中（${turnStats.workers || 1} 个进程）`) : item("turnBuiltin", "内置 TURN", "bad", "未运行：外网观众将无法播放，请查看运行日志中的 [turn]"));

	// 3) 中继地址
	const relay = turnStats?.relayIp;
	if (builtin && relay) {
		const remoteAgents = agents.online().filter((a) => a.ip && !/^(127\.|::1$)/.test(a.ip));
		if (/^127\./.test(relay) && remoteAgents.length) checks.push(item("relayIp", "TURN 中继地址", "bad", `${relay} 只能给同机的 UE 使用，渲染机 ${remoteAgents[0].ip} 无法访问：在「内置 TURN」中改为本机内网 IP`));
		else if (!isPrivateIp(relay) && !/^127\./.test(relay)) checks.push(item("relayIp", "TURN 中继地址", "warn", `${relay} 是公网地址：中继只在内网使用，应填渲染机能访问的本机内网 IP`));
		else checks.push(item("relayIp", "TURN 中继地址", "ok", relay));
	}

	// 4) 观众的 TURN 地址（按对外访问地址展开 {host}/{port}）
	const ice = buildIceServers(normalizeServers(s.turn || {}), { scope: "player", external: true, ...(base ? { host: base.hostRaw, port: base.port, secure: base.secure } : {}), ttl: 600, user: "selfcheck" });
	for (const srv of s.iceServers || []) ice.push(srv);
	const turnUrls = [...new Set(ice.flatMap((x) => [].concat(x.urls || [])).filter((u) => /^turns?:/i.test(u)))];
	const probes = await Promise.all(turnUrls.map(async (u) => ({ url: u, ...(await stunProbe(u)) })));
	const usable = probes.filter((p) => p.ok);
	for (const p of probes) {
		if (p.kind === "udp") continue;
		checks.push(item(`turn:${p.url}`, `TURN ${p.url.replace(/\?transport=tcp$/i, "")}`, p.ok ? "ok" : usable.length ? "warn" : "bad", p.ok ? p.detail : `${p.detail}${usable.length ? "（另有可用地址，浏览器会自动改用）" : ""}`, p.kind === "http" ? { fix: "directTurn" } : {}));
	}
	if (!turnUrls.length) checks.push(item("turnNone", "观众 TURN 地址", base ? "warn" : "bad", base ? "没有可下发给观众的 TURN 地址：外网观众可能无法播放" : "填写对外访问地址后才能生成"));

	// 5) 渲染机与程序
	const online = agents.online().length;
	const programs = store.listPrograms().filter((p) => p.enabled).length;
	checks.push(online ? item("agents", "渲染机", "ok", `${online} 台在线`) : item("agents", "渲染机", "warn", "没有在线的渲染机：在「渲染机 / GPU → 接入渲染机」中接入", { link: "#/machines" }));
	checks.push(programs ? item("programs", "程序", "ok", `${programs} 个已启用`) : item("programs", "程序", "warn", "还没有启用的程序", { link: "#/programs" }));

	// 6) 管理端暴露面
	const open = (config.security.adminAllow || []).some((c) => /^(0\.0\.0\.0\/0|::\/0)$/.test(String(c).trim()));
	const admins = store.listUsers().filter((u) => u.role === "admin" && !u.disabled);
	const noTotp = admins.filter((u) => !u.totp).length;
	if (open) checks.push(item("adminExposure", "管理端访问范围", noTotp ? "warn" : "ok", noTotp ? `对所有 IP 开放，且有 ${noTotp} 个管理员未开启两步验证` : "对所有 IP 开放（管理员均已开启两步验证）", noTotp ? { link: "#/account" } : {}));

	return { at: Date.now(), checks, base: base ? base.origin : null, ice, turnUrls };
}

module.exports = { runDiagnostics, stunProbe, parseTurnUrl, parseBase };
