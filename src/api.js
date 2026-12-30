"use strict";
/**
 * REST API（/api/v1）。默认需要登录（会话 Cookie 或 Bearer API 令牌）；opts.role 指定最低角色；写操作统一记审计。
 *   opts.public     无需登录          opts.playerSafe  观众口也可访问
 *   opts.tool       工具接口（设置 publicTools 后免登录）  opts.noToken  禁止 API 令牌调用（账户安全相关）
 *   opts.tokenOnly  只允许 API 令牌调用（业务系统后台使用，如单点登录链接）
 *   opts.rawBody    不解析 JSON，处理函数自行读取请求体（上传）
 */
const { sendJson, sendText } = require("./http.js");
const { hashPassword, verifyPasswordAsync, checkPasswordPolicy, signJwt, verifyJwt, hasRole } = require("./auth.js");
const { totpSecret, totpVerify, otpauthUrl, newApiToken } = require("./security.js");
const { pathfind, coordinateConvert } = require("./tools.js");
const { newId, lanIPv4s, isLoopbackHost, ipInList } = require("./util.js");
const { PROGRAM_ID_RE } = require("./store.js");
const { runDiagnostics } = require("./diagnostics.js");
const license = require("./license.js");

function registerApi(router, ctx) {
	const { store, scheduler, agents, signaling, metrics, settings, secrets, config, configCenter, limiter, version, alerts, log, packages } = ctx;
	const audit = (req, action, target, detail) => store.audit({ username: req.user?.username || "", ip: req.clientIp, action, target, detail });
	const httpErr = (status, message) => Object.assign(new Error(message), { status });
	const ttlSec = () => Math.round((config.security.sessionTtlHours || 8) * 3600);
	const roles = ["admin", "operator", "viewer"];
	const DUMMY_HASH = hashPassword("ps-platform-timing-guard"); // 用户不存在时也做一次口令校验，避免通过响应时间探测用户名

	const setSessionCookie = (req, res, token, maxAge) => {
		const secure = req.socket.encrypted || req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
		res.setHeader("Set-Cookie", `ps_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`);
	};
	const issueSession = (req, res, u) => setSessionCookie(req, res, signJwt({ typ: "session", sub: u.id, username: u.username, role: u.role, tv: u.token_version || 0 }, secrets.jwt, ttlSec()), ttlSec());
	/** 让该用户所有已登录会话失效（改口令、禁用、改角色、强制下线） */
	const revokeSessions = (id) => {
		const u = store.getUser(id);
		if (u) store.updateUser(id, { token_version: (u.token_version || 0) + 1 });
	};
	/*
	 * 演示账号：登录页公开显示用户名与口令（一键登录），供演示环境的访客体验。
	 * 只能是只读（viewer）用户；不能改口令、开两步验证、退出所有设备；不按用户名累计登录失败（口令本就公开，避免被人故意输错锁住）。
	 */
	const DEMO_KEY = "demoAccount";
	// portalLink：观众首页（门户）上「管理后台」链接的地址，仅在演示账号开启时显示；留空 = 不显示
	const demoConf = () => ({ enable: false, username: "demo", password: "", portalLink: "/admin/", ...(store.getSetting(DEMO_KEY) || {}) });
	/** 演示账号可用（已开启、用户存在且未被禁用）时返回其用户记录 */
	const demoUser = () => {
		const d = demoConf();
		const u = d.enable ? store.getUserByName(d.username) : null;
		return u && !u.disabled ? u : null;
	};
	const isDemoName = (name) => {
		const d = demoConf();
		return !!(d.enable && d.username && String(name || "").toLowerCase() === d.username.toLowerCase());
	};
	const isDemoUser = (u) => !!u && !u.token && isDemoName(u.username);
	const demoGuard = (req) => {
		if (isDemoUser(req.user)) throw httpErr(403, "演示账号不能修改账户设置");
	};

	/* ------------------------------------------------------------- 认证 */
	router.post(
		"/api/v1/auth/login",
		async (req, res, { body }) => {
			const username = String(body.username || "").slice(0, 64);
			const userKey = `user:${username.toLowerCase()}`;
			// 按来源 IP 和用户名分别计数：同一 IP 爆破、或多 IP 轮换爆破同一账号都会被锁定
			// 演示账号的口令是公开的，不按用户名锁定（否则任何人故意输错几次就能让所有访客无法登录）
			const perUser = !isDemoName(username);
			const locked = limiter.isLocked(req.clientIp) || (perUser && limiter.isLocked(userKey));
			if (locked) throw httpErr(429, `登录失败次数过多，请 ${locked} 秒后再试`);
			const u = store.getUserByName(username);
			const fail = (msg = "用户名或口令错误") => {
				limiter.fail(req.clientIp);
				if (perUser) limiter.fail(userKey);
				metrics.inc("loginFailures");
				store.audit({ username, ip: req.clientIp, action: "auth.login_failed" });
				if (limiter.isLocked(req.clientIp)) alerts.notify("security.login_locked", `来自 ${req.clientIp} 的登录连续失败，已锁定`, { key: req.clientIp });
				throw httpErr(401, msg);
			};
			const passOk = await verifyPasswordAsync(String(body.password || ""), u ? u.password_hash : DUMMY_HASH);
			if (!u || u.disabled || !passOk) fail();
			if (u.totp_secret) {
				if (!body.code) return sendJson(res, 401, { error: "请输入两步验证码", totpRequired: true });
				if (!totpVerify(u.totp_secret, body.code, `u${u.id}`)) fail("两步验证码错误");
			}
			limiter.success(req.clientIp);
			limiter.success(userKey);
			store.updateUser(u.id, { last_login_at: Date.now() });
			issueSession(req, res, u);
			store.audit({ username: u.username, ip: req.clientIp, action: "auth.login" });
			metrics.inc("logins");
			sendJson(res, 200, { user: { id: u.id, username: u.username, role: u.role, totp: !!u.totp_secret }, mustChangePassword: !!store.getSetting(`mustChange:${u.id}`) });
		},
		{ public: true }
	);
	router.post("/api/v1/auth/logout", async (req, res) => (setSessionCookie(req, res, "", 0), sendJson(res, 200, { ok: true })), { public: true });
	// 登录页读取：开启演示账号时返回用户名与口令（仅管理口，来源须在管理端允许网段内）
	router.get(
		"/api/v1/auth/demo",
		async (req, res) => {
			const u = demoUser();
			res.setHeader("Cache-Control", "no-store");
			sendJson(res, 200, u ? { enable: true, username: u.username, password: demoConf().password } : { enable: false });
		},
		{ public: true }
	);
	// 观众首页读取：演示时显示「管理后台」入口（观众口可用；不含账号信息）
	router.get(
		"/api/v1/public/portal",
		async (req, res) => {
			res.setHeader("Cache-Control", "no-store");
			sendJson(res, 200, { adminUrl: (demoUser() && demoConf().portalLink) || null });
		},
		{ public: true, playerSafe: true }
	);

	/*
	 * 单点登录（业务系统免登录进入管理端）：业务系统后台用管理员 API 令牌为某个用户生成一次性登录链接，
	 * 浏览器打开后直接登录为该用户（不再要求口令与两步验证——由持有管理员令牌的业务系统负责身份认证）。
	 * 链接默认 60 秒内有效、只能使用一次。
	 */
	const ssoUsed = new Map(); // jti -> 过期时间（防止重放）
	router.post(
		"/api/v1/auth/sso-link",
		async (req, res, { body }) => {
			const name = String(body.username || "").trim();
			const u = name ? store.getUserByName(name) : body.userId ? store.getUser(+body.userId) : null;
			if (!u) throw httpErr(404, "用户不存在");
			if (u.disabled) throw httpErr(409, "该用户已被禁用");
			const ttl = Math.min(600, Math.max(10, Math.round(+body.ttl || 60)));
			const redirect = /^\/[a-z-]*$/.test(String(body.redirect || "")) ? body.redirect : "/";
			let base = String(body.base || "").trim().replace(/\/+$/, "");
			if (base && !/^https?:\/\/[^/\s?#]+$/i.test(base)) throw httpErr(400, "base 须为 http(s)://主机[:端口]（管理端地址，不带路径）");
			if (!base) base = `${req.socket.encrypted || req.headers["x-forwarded-proto"] === "https" ? "https" : "http"}://${req.headers.host}`;
			const t = signJwt({ typ: "sso", sub: u.id, tv: u.token_version || 0, jti: newId(16), r: redirect }, secrets.jwt, ttl);
			audit(req, "auth.sso_link", u.username, { ttl, by: req.user.username });
			sendJson(res, 200, { url: `${base}/api/v1/auth/sso?t=${t}`, username: u.username, expiresAt: Date.now() + ttl * 1000 });
		},
		{ role: "admin", tokenOnly: true }
	);
	router.get(
		"/api/v1/auth/sso",
		async (req, res, { query }) => {
			const fail = (msg) => sendText(res, 403, `${msg}，请从业务系统重新进入。\n`);
			const c = verifyJwt(query.t, secrets.jwt);
			if (!c || c.typ !== "sso" || !c.jti) return fail("登录链接无效或已过期");
			const now = Date.now();
			for (const [k, exp] of ssoUsed) if (exp < now) ssoUsed.delete(k);
			if (ssoUsed.has(c.jti)) return fail("登录链接已使用过");
			const u = store.getUser(c.sub);
			if (!u || u.disabled || (u.token_version || 0) !== (c.tv || 0)) return fail("该用户不可用或登录已被撤销");
			ssoUsed.set(c.jti, (c.exp || 0) * 1000 || now + 600000);
			store.updateUser(u.id, { last_login_at: now });
			issueSession(req, res, u);
			store.audit({ username: u.username, ip: req.clientIp, action: "auth.sso_login" });
			metrics.inc("logins");
			res.writeHead(302, { Location: `/admin/#${/^\/[a-z-]*$/.test(c.r || "") ? c.r : "/"}`, "Cache-Control": "no-store" });
			res.end();
		},
		{ public: true }
	);
	router.post(
		"/api/v1/auth/logout-all",
		async (req, res) => {
			demoGuard(req); // 否则一位访客就能让所有访客的登录失效
			revokeSessions(req.user.id);
			setSessionCookie(req, res, "", 0);
			audit(req, "auth.logout_all", req.user.username);
			sendJson(res, 200, { ok: true });
		},
		{ role: "viewer", noToken: true }
	);
	router.get(
		"/api/v1/auth/me",
		async (req, res) => {
			const u = req.user.token ? null : store.getUser(req.user.id);
			sendJson(res, 200, { user: { ...req.user, totp: !!u?.totp_secret, demo: isDemoUser(req.user) }, mustChangePassword: u ? !!store.getSetting(`mustChange:${u.id}`) : false, version, publicBaseUrl: settings.get().publicBaseUrl || "" });
		},
		{ role: "viewer" }
	);
	router.post(
		"/api/v1/auth/password",
		async (req, res, { body }) => {
			demoGuard(req);
			const u = store.getUser(req.user.id);
			if (!(await verifyPasswordAsync(String(body.oldPassword || ""), u.password_hash))) throw httpErr(400, "原口令错误");
			const bad = checkPasswordPolicy(body.newPassword);
			if (bad) throw httpErr(400, bad);
			if (body.newPassword === body.oldPassword) throw httpErr(400, "新口令不能与原口令相同");
			store.updateUser(u.id, { password_hash: hashPassword(body.newPassword) });
			revokeSessions(u.id); // 其它设备上的登录立即失效
			issueSession(req, res, store.getUser(u.id)); // 当前会话换新
			store.setSetting(`mustChange:${u.id}`, false);
			audit(req, "auth.change_password", u.username);
			sendJson(res, 200, { ok: true });
		},
		{ role: "viewer", noToken: true }
	);
	// 两步验证（TOTP）
	router.post(
		"/api/v1/auth/totp/setup",
		async (req, res) => {
			demoGuard(req);
			const secret = totpSecret();
			store.setSetting(`totpPending:${req.user.id}`, { secret, at: Date.now() });
			sendJson(res, 200, { secret, otpauth: otpauthUrl(secret, req.user.username) });
		},
		{ role: "viewer", noToken: true }
	);
	router.post(
		"/api/v1/auth/totp/enable",
		async (req, res, { body }) => {
			demoGuard(req);
			const pending = store.getSetting(`totpPending:${req.user.id}`);
			if (!pending || Date.now() - pending.at > 10 * 60 * 1000) throw httpErr(400, "请重新生成密钥");
			if (!totpVerify(pending.secret, body.code, `u${req.user.id}`)) throw httpErr(400, "验证码错误，请确认手机时间准确");
			store.updateUser(req.user.id, { totp_secret: pending.secret });
			store.setSetting(`totpPending:${req.user.id}`, null);
			audit(req, "auth.totp_enable", req.user.username);
			sendJson(res, 200, { ok: true });
		},
		{ role: "viewer", noToken: true }
	);
	router.post(
		"/api/v1/auth/totp/disable",
		async (req, res, { body }) => {
			demoGuard(req);
			const u = store.getUser(req.user.id);
			if (!(await verifyPasswordAsync(String(body.password || ""), u.password_hash))) throw httpErr(400, "口令错误");
			store.updateUser(u.id, { totp_secret: null });
			audit(req, "auth.totp_disable", u.username);
			sendJson(res, 200, { ok: true });
		},
		{ role: "viewer", noToken: true }
	);

	/* ------------------------------------------------------------- 概览 */
	router.get("/api/v1/overview", async (req, res) => sendJson(res, 200, ctx.overview()), { role: "viewer" });
	router.get("/api/v1/stats/series", async (req, res, { query }) => sendJson(res, 200, { range: query.range === "24h" ? "24h" : "1h", points: metrics.series(query.range) }), { role: "viewer" });

	/* ------------------------------------------------------------- 授权 */
	const licenseOut = () => {
		const st = license.currentLicense(store);
		const base = license.hubUrl() || license.DEFAULT_HUB_URL;
		const isActivated = st.edition !== "community" && (st.state === "valid" || st.state === "grace");
		const rawCust = st.claims?.customer || "";
		const customer = (isActivated || st.claims?.serial || String(rawCust).includes("@")) ? "" : rawCust;
		return {
			edition: st.edition,
			state: st.state,
			reason: st.reason || "",
			serial: st.claims?.serial || "",
			customer,
			expiresAt: st.expiresAt || null,
			perpetual: !!st.perpetual,
			limits: st.limits,
			machineCode: license.machineCode(config.dataDir || "ueps"),
			buyUrl: isActivated ? "" : `${base}/portal/products/${license.PRODUCT_CODE}`,
			upgradePath: "/upgrade",
		};
	};
	router.get(
		"/upgrade",
		async (req, res) => {
			const out = licenseOut();
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(license.upgradePageHtml({ status: out, buyUrl: out.buyUrl, machineId: out.machineCode }));
		},
		{ public: true }
	);
	router.get(
		"/upgrade.js",
		async (req, res) => {
			res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
			res.end(license.upgradePageJs());
		},
		{ public: true }
	);
	router.get("/api/v1/license", async (req, res) => sendJson(res, 200, licenseOut()), { role: "viewer" });
	router.put(
		"/api/v1/license",
		async (req, res, { body }) => {
			const tok = String(body?.license || "").trim();
			const mc = license.machineCode(config.dataDir || "ueps");
			const chk = license.verifyLicenseToken(tok, { machineId: mc });
			if (chk.state !== "valid" && chk.state !== "grace") throw httpErr(400, chk.reason || "License 校验失败");
			store.setSetting("license_token", tok);
			audit(req, "license.install", chk.claims?.serial || chk.edition, { edition: chk.edition });
			sendJson(res, 200, licenseOut());
		},
		{ role: "admin" }
	);
	router.post(
		"/api/v1/license/activate",
		async (req, res, { body }) => {
			const email = String(body?.email || "").trim(), password = String(body?.password || ""), activationCode = String(body?.activationCode || body?.activation_code || "").trim();
			if (!activationCode) throw httpErr(400, "请输入 20 位激活码");
			if ((email && !password) || (!email && password)) throw httpErr(400, "使用账号密码模式时，请同时填写思锐云商城邮箱与密码");
			const mc = license.machineCode(config.dataDir || "ueps");
			let act;
			try {
				act = await license.activateOnline({ email, password, totp: String(body?.totp || "").trim(), activationCode, machineId: mc });
			} catch (e) {
				throw httpErr(422, e.message || "在线激活失败");
			}
			const chk = license.verifyLicenseToken(act.license, { machineId: mc });
			if (chk.state !== "valid" && chk.state !== "grace") throw httpErr(400, chk.reason || "签发的 License 校验失败");
			store.setSetting("license_token", act.license);
			if (act.verifyToken) store.setSetting("license_verify_token", act.verifyToken);
			audit(req, "license.activate", act.serial || chk.edition, { edition: chk.edition });
			sendJson(res, 200, licenseOut());
		},
		{ role: "admin" }
	);
	router.del(
		"/api/v1/license",
		async (req, res) => {
			const vtok = store.getSetting("license_verify_token", "");
			const cur = licenseOut();
			if (vtok && cur.serial) {
				try { await license.deactivateOnline({ serial: cur.serial, machineId: cur.machineCode, bearer: vtok }); } catch {}
			}
			store.setSetting("license_token", "");
			store.setSetting("license_verify_token", "");
			audit(req, "license.remove", "community");
			sendJson(res, 200, licenseOut());
		},
		{ role: "admin" }
	);

	/* ------------------------------------------------------------- 程序 */
	router.get(
		"/api/v1/programs",
		async (req, res) => {
			const snap = new Map(scheduler.snapshot().programs.map((p) => [p.id, p]));
			sendJson(res, 200, store.listPrograms().map((p) => ({ ...p, runtime: snap.get(p.id) || null })));
		},
		{ role: "viewer" }
	);
	router.get(
		"/api/v1/programs/:id",
		async (req, res, { params }) => {
			const p = store.getProgram(params.id);
			if (!p) throw httpErr(404, "程序不存在");
			sendJson(res, 200, p);
		},
		{ role: "viewer" }
	);
	router.post(
		"/api/v1/programs",
		async (req, res, { body }) => {
			const lim = license.currentLicense(store).limits;
			if (lim.maxPrograms > 0 && store.listPrograms().length >= lim.maxPrograms) {
				throw httpErr(402, license.upgradeHint(`超过 ${lim.maxPrograms} 个应用配置`));
			}
			const p = store.createProgram(body);
			scheduler.loadPrograms();
			audit(req, "program.create", p.id, body);
			sendJson(res, 201, p);
		},
		{ role: "operator" }
	);
	router.put(
		"/api/v1/programs/:id",
		async (req, res, { params, body }) => {
			const p = store.updateProgram(params.id, body);
			if (!p) throw httpErr(404, "程序不存在");
			scheduler.loadPrograms();
			audit(req, "program.update", p.id, body);
			sendJson(res, 200, p);
		},
		{ role: "operator" }
	);
	router.del(
		"/api/v1/programs/:id",
		async (req, res, { params }) => {
			if (!store.deleteProgram(params.id)) throw httpErr(404, "程序不存在");
			scheduler.loadPrograms();
			audit(req, "program.delete", params.id);
			sendJson(res, 200, { ok: true });
		},
		{ role: "admin" }
	);

	/* ------------------------------------------------------------- 实例 */
	router.get("/api/v1/instances", async (req, res) => sendJson(res, 200, scheduler.snapshot().instances), { role: "viewer" });
	router.post(
		"/api/v1/instances",
		async (req, res, { body }) => {
			const inst = scheduler.startInstance(String(body.programId || "").toLowerCase(), { machineId: body.machineId || undefined });
			metrics.inc("instancesStarted");
			audit(req, "instance.start", inst.id, { programId: inst.programId, machineId: inst.machineId, gpu: inst.gpu });
			sendJson(res, 201, { id: inst.id, machineId: inst.machineId, gpu: inst.gpu });
		},
		{ role: "operator" }
	);
	router.post(
		"/api/v1/instances/:id/stop",
		async (req, res, { params }) => {
			if (!scheduler.stopInstance(params.id, `stopped by ${req.user.username}`)) throw httpErr(404, "实例不存在");
			audit(req, "instance.stop", params.id);
			sendJson(res, 200, { ok: true });
		},
		{ role: "operator" }
	);
	router.post(
		"/api/v1/instances/:id/drain",
		async (req, res, { params }) => {
			if (!scheduler.drainInstance(params.id)) throw httpErr(404, "实例不存在");
			audit(req, "instance.drain", params.id);
			sendJson(res, 200, { ok: true });
		},
		{ role: "operator" }
	);

	/* ------------------------------------------------------------- 机器 */
	router.get("/api/v1/machines", async (req, res) => sendJson(res, 200, agents.snapshot()), { role: "viewer" });
	router.put(
		"/api/v1/machines/:id",
		async (req, res, { params, body }) => {
			const m = store.updateMachine(params.id, body);
			if (!m) throw httpErr(404, "机器不存在");
			scheduler.scaleAll();
			audit(req, "machine.update", params.id, body);
			sendJson(res, 200, m);
		},
		{ role: "operator" }
	);
	router.del(
		"/api/v1/machines/:id",
		async (req, res, { params }) => {
			if (agents.get(params.id)) throw httpErr(409, "机器在线，不能删除（可先停用）");
			if (!store.deleteMachine(params.id)) throw httpErr(404, "机器不存在");
			audit(req, "machine.delete", params.id);
			sendJson(res, 200, { ok: true });
		},
		{ role: "admin" }
	);
	/**
	 * 渲染机访问平台管理口的地址：默认取管理员当前访问管理端所用的地址（渲染机与其同在内网）；
	 * 「接入渲染机」中可改为其它地址（例如在服务器本机用 127.0.0.1 打开管理端时，渲染机无法使用该地址）。
	 */
	const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/i;
	const normalizeHost = (value) => {
		const s = String(value || "")
			.trim()
			.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
			.replace(/\/.*$/, "");
		const m = s.length <= 255 && s.match(HOST_RE);
		if (!m) throw httpErr(400, "地址格式不正确：填写渲染机能访问的 IP 或域名，可带端口，例如 192.168.1.10:88");
		if (m[1] && (+m[1] < 1 || +m[1] > 65535)) throw httpErr(400, "端口必须在 1–65535 之间");
		return s.toLowerCase();
	};
	const adminOrigin = (req, override) => {
		const host = override ? normalizeHost(override) : req.headers.host || `127.0.0.1:${config.http.port}`;
		const tls = !!config.http.tls?.admin;
		return { host, http: `${tls ? "https" : "http"}://${host}`, ws: `${tls ? "wss" : "ws"}://${host}` };
	};
	/** 地址候选：当前访问地址、配置的 UE 连接地址、本机网卡地址（管理口端口） */
	const hostCandidates = (req) => {
		const out = [];
		const add = (host, label) => {
			if (!host) return;
			host = String(host).toLowerCase();
			if (!out.some((x) => x.host === host)) out.push({ host, label, loopback: isLoopbackHost(host) });
		};
		add(req.headers.host, "当前访问管理端的地址");
		if (config.gateway.ueHost && config.gateway.ueHost !== "auto") add(config.gateway.ueHost, "配置的 UE 连接地址");
		for (const a of lanIPv4s()) add(`${a.address}:${config.http.port}`, `本机网卡 ${a.name}`);
		return out;
	};
	const downloadUrls = (req, override) => {
		const o = adminOrigin(req, override);
		return { windows: `${o.http}/download/agent/windows`, windowsExe: `${o.http}/download/agent/windows-exe`, linux: `${o.http}/download/agent/linux` };
	};
	router.get(
		"/api/v1/agent-install",
		async (req, res, { query }) => {
			const o = adminOrigin(req, query.host);
			const isAdmin = hasRole(req.user.role, "admin") && !req.user.token;
			const tok = isAdmin ? secrets.agentToken : "<令牌（管理员可见）>";
			const dl = downloadUrls(req, query.host);
			const args = `--agent --url ${o.ws}/agent --token ${tok} --id render-01`;
			sendJson(res, 200, {
				url: `${o.ws}/agent`,
				address: o.host,
				loopback: isLoopbackHost(o.host),
				hosts: hostCandidates(req),
				token: isAdmin ? secrets.agentToken : null,
				downloads: dl,
				// 运行命令（在程序所在目录执行）。Windows 路径不要以 \ 结尾再加引号：\" 会被当成转义的引号
				windows: `.\\ps-platform.exe ${args} --allow-exe D:\\UEProject`,
				linux: `./ps-platform ${args} --allow-exe /opt/ue`,
				// 下载命令（PowerShell / Linux shell）：关闭进度条可让 Windows PowerShell 5.1 的下载快数十倍
				windowsDownload: `$ProgressPreference = 'SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri ${dl.windowsExe} -OutFile ps-platform.exe`,
				linuxDownload: `curl -fL -o ps-platform ${dl.linux} && chmod +x ps-platform`,
				// 批量部署：用安装链接下载的安装程序静默安装（已包含平台地址与令牌）
				windowsSilent: `Start-Process -Wait .\\ps-platform-agent-setup.exe -ArgumentList '/S','/id=render-01','/allow-exe=D:\\UEProject'`,
			});
		},
		{ role: "operator" }
	);
	// Windows 安装链接：24 小时内在渲染机浏览器中打开即可下载已包含平台地址与接入令牌的安装程序
	router.post(
		"/api/v1/agent-setup-link",
		async (req, res, { body }) => {
			const o = adminOrigin(req, body?.host);
			const ttl = 24 * 3600;
			const k = signJwt({ typ: "agent-setup", ws: `${o.ws}/agent`, http: o.http, by: req.user.username }, secrets.jwt, ttl);
			audit(req, "agent.setup_link", o.host);
			sendJson(res, 200, { url: `${o.http}/download/agent/windows-setup?k=${k}`, expiresAt: Date.now() + ttl * 1000, available: !!packages.resolve("windows") });
		},
		{ role: "admin", noToken: true }
	);

	/* ------------------------------------------------------- Agent 安装包 */
	router.get(
		"/api/v1/agent-packages",
		async (req, res, { query }) => sendJson(res, 200, { ...packages.status(), downloads: downloadUrls(req, query.host) }),
		{ role: "operator" }
	);
	router.put(
		"/api/v1/agent-packages/:target",
		async (req, res, { params }) => {
			packages.target(params.target);
			const total = Number(req.headers["content-length"]) || 0;
			try {
				// 不随出错销毁请求流：保证能把错误原因返回给浏览器
				const r = await packages.save(params.target, req.iterator({ destroyOnReturn: false }), { total, origin: "upload", by: req.user.username });
				audit(req, "agent_package.upload", params.target, { size: r.size, sha256: r.sha256 });
				sendJson(res, 200, packages.status().targets[params.target]);
			} catch (e) {
				res.setHeader("Connection", "close"); // 剩余的上传数据不再读取
				throw e;
			}
		},
		{ role: "admin", rawBody: true }
	);
	router.post(
		"/api/v1/agent-packages/:target/fetch",
		async (req, res, { params }) => {
			const job = packages.startFetch(params.target, req.user.username);
			audit(req, "agent_package.fetch", params.target, { url: job.url });
			sendJson(res, 202, packages.status().targets[params.target]);
		},
		{ role: "admin" }
	);
	router.del(
		"/api/v1/agent-packages/:target",
		async (req, res, { params }) => {
			if (!packages.remove(params.target)) throw httpErr(404, "没有已上传的安装包");
			audit(req, "agent_package.delete", params.target);
			if (params.target === "windows") packages.prepare().catch(() => {}); // Windows 打包运行时改回由平台自身在后台生成
			sendJson(res, 200, packages.status().targets[params.target]);
		},
		{ role: "admin" }
	);
	router.post(
		"/api/v1/agent-token/rotate",
		async (req, res) => {
			const token = secrets.rotateAgentToken();
			audit(req, "agent.rotate_token");
			sendJson(res, 200, { token });
		},
		{ role: "admin", noToken: true }
	);

	/* ------------------------------------------------------------- 会话 */
	router.get("/api/v1/sessions/live", async (req, res) => sendJson(res, 200, signaling.livePlayers()), { role: "viewer" });
	router.post(
		"/api/v1/sessions/:id/kick",
		async (req, res, { params }) => {
			if (!signaling.kick(params.id)) throw httpErr(404, "观众不存在");
			audit(req, "session.kick", params.id);
			sendJson(res, 200, { ok: true });
		},
		{ role: "operator" }
	);
	router.get("/api/v1/sessions/history", async (req, res, { query }) => sendJson(res, 200, store.querySessions(query)), { role: "viewer" });
	// 导出 CSV（Excel 直接打开：UTF-8 BOM + CRLF），最多 10 万行
	router.get(
		"/api/v1/sessions/export",
		async (req, res, { query }) => {
			const rows = store.exportSessions(query);
			const cols = [
				["开始时间", (r) => new Date(r.started_at).toLocaleString("zh-CN", { hour12: false })],
				["结束时间", (r) => (r.ended_at ? new Date(r.ended_at).toLocaleString("zh-CN", { hour12: false }) : "")],
				["时长(秒)", (r) => (r.ended_at ? Math.round((r.ended_at - r.started_at) / 1000) : "")],
				["程序", (r) => r.program_id],
				["观众 IP", (r) => r.client_ip],
				["外网", (r) => (r.external ? "是" : "否")],
				["实例", (r) => r.instance_id || ""],
				["机器", (r) => r.machine_id || ""],
				["链路", (r) => r.transport || ""],
				["平均码率(kbps)", (r) => r.avg_kbps ?? ""],
				["平均延迟(ms)", (r) => r.avg_rtt_ms ?? ""],
				["平均帧率", (r) => r.avg_fps ?? ""],
				["结束原因", (r) => r.end_reason || ""],
				["访问链接", (r) => r.share_link_id || ""],
				["浏览器", (r) => r.user_agent || ""],
			];
			const cell = (v) => {
				let s = String(v ?? "");
				if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // 防 CSV 公式注入（Excel 会执行以 = + - @ 开头的单元格）
				return /[",\r\n]/.test(s) || s.startsWith("'") ? '"' + s.replace(/"/g, '""') + '"' : s;
			};
			const NL = String.fromCharCode(13, 10);
			const body = String.fromCharCode(0xfeff) + [cols.map((c) => c[0]).join(","), ...rows.map((r) => cols.map((c) => cell(c[1](r))).join(","))].join(NL) + NL;
			audit(req, "session.export", query.program || "", { rows: rows.length });
			res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "no-store", "Content-Disposition": `attachment; filename="sessions-${new Date().toISOString().slice(0, 10)}.csv"` });
			res.end(body);
		},
		{ role: "viewer" }
	);
	router.get(
		"/api/v1/sessions/stats",
		async (req, res, { query }) => {
			const days = Math.min(90, Math.max(1, +query.days || 7));
			sendJson(res, 200, { days, programs: store.sessionStats(Date.now() - days * 86400000) });
		},
		{ role: "viewer" }
	);

	/* ------------------------------------------------------------- 分享链接 */
	router.get("/api/v1/share-links", async (req, res) => sendJson(res, 200, store.listShareLinks()), { role: "viewer" });
	router.post(
		"/api/v1/share-links",
		async (req, res, { body }) => {
			const pid = String(body.programId || "").toLowerCase();
			if (!PROGRAM_ID_RE.test(pid) || !store.getProgram(pid)) throw httpErr(400, "程序不存在");
			const hours = Math.max(0, +body.hours || 0);
			const id = newId(12);
			const expiresAt = hours ? Date.now() + hours * 3600000 : null;
			const link = store.createShareLink({ id, program_id: pid, note: String(body.note || "").slice(0, 200), expires_at: expiresAt, max_uses: Math.max(0, +body.maxUses || 0), created_by: req.user.username, vip: !!body.vip });
			const token = signJwt({ typ: "share", pid, lid: id }, secrets.jwt, hours ? hours * 3600 : 0);
			audit(req, "share.create", id, { programId: pid, hours, maxUses: link.max_uses, vip: link.vip });
			sendJson(res, 201, { ...link, path: `/play/${encodeURIComponent(pid)}?token=${token}` });
		},
		{ role: "operator" }
	);
	// 重新获取已有链接的地址（令牌按原有效期重新签发；原链接仍然有效），避免"只显示一次"导致丢失后只能重建
	router.post(
		"/api/v1/share-links/:id/url",
		async (req, res, { params }) => {
			const link = store.getShareLink(params.id);
			if (!link) throw httpErr(404, "链接不存在");
			if (link.revoked) throw httpErr(409, "链接已作废");
			const left = link.expires_at ? Math.floor((link.expires_at - Date.now()) / 1000) : 0;
			if (link.expires_at && left <= 0) throw httpErr(409, "链接已过期");
			const token = signJwt({ typ: "share", pid: link.program_id, lid: link.id }, secrets.jwt, left > 0 ? left : 0);
			sendJson(res, 200, { path: `/play/${encodeURIComponent(link.program_id)}?token=${token}` });
		},
		{ role: "operator" }
	);
	router.post(
		"/api/v1/share-links/:id/revoke",
		async (req, res, { params }) => {
			if (!store.revokeShareLink(params.id)) throw httpErr(404, "链接不存在");
			audit(req, "share.revoke", params.id);
			sendJson(res, 200, { ok: true });
		},
		{ role: "operator" }
	);

	/* ------------------------------------------------------------- 用户 */
	router.get("/api/v1/users", async (req, res) => sendJson(res, 200, store.listUsers()), { role: "admin" });
	router.post(
		"/api/v1/users",
		async (req, res, { body }) => {
			const username = String(body.username || "").trim();
			if (!/^[\w.@-]{2,32}$/.test(username)) throw httpErr(400, "用户名为 2-32 位字母、数字或 _ . @ -");
			if (!roles.includes(body.role)) throw httpErr(400, "角色取值：admin / operator / viewer");
			const bad = checkPasswordPolicy(body.password);
			if (bad) throw httpErr(400, bad);
			if (store.getUserByName(username)) throw httpErr(409, "用户名已存在");
			const u = store.createUser({ username, password_hash: hashPassword(body.password), role: body.role });
			audit(req, "user.create", username, { role: body.role });
			sendJson(res, 201, { id: u.id, username: u.username, role: u.role });
		},
		{ role: "admin", noToken: true }
	);
	const lastAdminGuard = (u, fields) => {
		const demoting = (fields.role && fields.role !== "admin") || fields.disabled;
		if (u.role === "admin" && demoting && store.listUsers().filter((x) => x.role === "admin" && !x.disabled).length <= 1) throw httpErr(409, "至少保留一个可用的管理员");
	};
	router.put(
		"/api/v1/users/:id",
		async (req, res, { params, body }) => {
			const id = +params.id;
			const u = store.getUser(id);
			if (!u) throw httpErr(404, "用户不存在");
			const fields = {};
			if (body.role !== undefined) {
				if (!roles.includes(body.role)) throw httpErr(400, "角色取值：admin / operator / viewer");
				fields.role = body.role;
			}
			if (body.disabled !== undefined) fields.disabled = !!body.disabled;
			if (fields.disabled && id === req.user.id) throw httpErr(409, "不能禁用当前登录的用户");
			if (body.password) {
				const bad = checkPasswordPolicy(body.password);
				if (bad) throw httpErr(400, bad);
				fields.password_hash = hashPassword(body.password);
			}
			if (body.resetTotp) fields.totp_secret = null;
			if (isDemoName(u.username) && ((fields.role && fields.role !== "viewer") || fields.password_hash)) throw httpErr(409, "这是演示账号：角色固定为只读，口令请在「系统设置 → 演示账号」中修改");
			lastAdminGuard(u, fields);
			const next = store.updateUser(id, fields);
			if (fields.role || fields.disabled || fields.password_hash) revokeSessions(id); // 权限变化立即生效
			audit(req, "user.update", u.username, { role: fields.role, disabled: fields.disabled, password: !!body.password, resetTotp: !!body.resetTotp });
			sendJson(res, 200, { id: next.id, username: next.username, role: next.role, disabled: next.disabled });
		},
		{ role: "admin", noToken: true }
	);
	router.post(
		"/api/v1/users/:id/logout",
		async (req, res, { params }) => {
			const u = store.getUser(+params.id);
			if (!u) throw httpErr(404, "用户不存在");
			revokeSessions(u.id);
			audit(req, "user.force_logout", u.username);
			sendJson(res, 200, { ok: true });
		},
		{ role: "admin", noToken: true }
	);
	router.del(
		"/api/v1/users/:id",
		async (req, res, { params }) => {
			const id = +params.id;
			const u = store.getUser(id);
			if (!u) throw httpErr(404, "用户不存在");
			if (id === req.user.id) throw httpErr(409, "不能删除当前登录的用户");
			if (isDemoName(u.username)) throw httpErr(409, "这是演示账号：请先在「系统设置 → 演示账号」中关闭");
			lastAdminGuard(u, { disabled: true });
			store.deleteUser(id);
			audit(req, "user.delete", u.username);
			sendJson(res, 200, { ok: true });
		},
		{ role: "admin", noToken: true }
	);

	/* ------------------------------------------------------------- 演示账号 */
	const demoView = () => {
		const d = demoConf();
		const u = store.getUserByName(d.username);
		return { ...d, exists: !!u, role: u?.role || null, disabled: !!u?.disabled };
	};
	router.get("/api/v1/demo-account", async (req, res) => sendJson(res, 200, demoView()), { role: "admin", noToken: true });
	router.put(
		"/api/v1/demo-account",
		async (req, res, { body }) => {
			const enable = !!body.enable;
			const username = String(body.username ?? "").trim();
			const password = String(body.password ?? "");
			const portalLink = body.portalLink === undefined ? demoConf().portalLink : String(body.portalLink || "").trim();
			if (!/^[\w.@-]{2,32}$/.test(username)) throw httpErr(400, "用户名为 2-32 位字母、数字或 _ . @ -");
			// 只允许站内路径或 http(s) 地址（门户页把它作为链接，防止 javascript: 等）
			if (portalLink && (portalLink.length > 300 || !/^(\/(?!\/)\S*|https?:\/\/[^\s/]+(\/\S*)?)$/i.test(portalLink))) throw httpErr(400, "门户入口须为 /admin/ 这样的站内路径或 http(s):// 地址");
			if (enable) {
				const bad = checkPasswordPolicy(password);
				if (bad) throw httpErr(400, bad);
			}
			const prev = demoConf();
			const u = store.getUserByName(username);
			if (enable && u && u.role !== "viewer") throw httpErr(409, `用户 ${username} 不是只读用户，演示账号只能使用只读（viewer）用户：请换一个用户名`);
			const renamed = prev.username && prev.username.toLowerCase() !== username.toLowerCase();
			store.transaction(() => {
				// 换了用户名 / 关闭：原演示账号停用（口令已公开过），会话立即失效
				const retire = (name) => {
					const old = store.getUserByName(name);
					if (old && old.role === "viewer" && !old.disabled) {
						store.updateUser(old.id, { disabled: true });
						revokeSessions(old.id);
					}
				};
				if (prev.enable && (renamed || !enable)) retire(prev.username);
				if (enable) {
					let du = u;
					if (!du) du = store.createUser({ username, password_hash: hashPassword(password), role: "viewer" });
					else if (du.disabled || renamed || !prev.enable || prev.password !== password) {
						store.updateUser(du.id, { password_hash: hashPassword(password), disabled: false });
						revokeSessions(du.id);
					}
					if (du.totp_secret) store.updateUser(du.id, { totp_secret: null }); // 两步验证会挡住访客
					store.setSetting(`mustChange:${du.id}`, false);
				}
				store.setSetting(DEMO_KEY, { enable, username, password, portalLink });
			});
			audit(req, "demo.update", username, { enable, renamed: renamed || undefined });
			sendJson(res, 200, demoView());
		},
		{ role: "admin", noToken: true }
	);

	/* ------------------------------------------------------------- API 令牌（二次开发） */
	router.get("/api/v1/api-tokens", async (req, res) => sendJson(res, 200, store.listApiTokens()), { role: "admin", noToken: true });
	router.post(
		"/api/v1/api-tokens",
		async (req, res, { body }) => {
			const name = String(body.name || "").trim().slice(0, 64);
			if (!name) throw httpErr(400, "请填写令牌名称（用途）");
			if (!roles.includes(body.role)) throw httpErr(400, "角色取值：admin / operator / viewer");
			const days = Math.max(0, +body.days || 0);
			const t = newApiToken();
			store.createApiToken({ id: t.id, name, token_hash: t.hash, role: body.role, created_by: req.user.username, expires_at: days ? Date.now() + days * 86400000 : null });
			audit(req, "api_token.create", name, { role: body.role, days });
			sendJson(res, 201, { id: t.id, name, role: body.role, token: t.token }); // 明文只返回这一次
		},
		{ role: "admin", noToken: true }
	);
	router.del(
		"/api/v1/api-tokens/:id",
		async (req, res, { params }) => {
			if (!store.revokeApiToken(params.id)) throw httpErr(404, "令牌不存在");
			audit(req, "api_token.revoke", params.id);
			sendJson(res, 200, { ok: true });
		},
		{ role: "admin", noToken: true }
	);

	/* ------------------------------------------------------------- 设置 / 日志 / 备份 / 审计 / 系统 */
	router.get("/api/v1/settings", async (req, res) => sendJson(res, 200, settings.view()), { role: "admin" });
	router.put(
		"/api/v1/settings",
		async (req, res, { body }) => {
			const v = settings.update(body);
			audit(req, "settings.update", "runtime", { keys: Object.keys(body) });
			sendJson(res, 200, v);
		},
		{ role: "admin", noToken: true }
	);
	/*
	 * 系统参数（配置中心）：原来写在 config.json / 环境变量中的启动参数，改在管理端维护。
	 * 读取需管理员；修改与恢复默认只允许管理员的登录会话（不可用 API 令牌），带版本号防止覆盖他人的修改，逐项记入审计。
	 */
	/** 保存前检查：修改「管理端允许访问的网段 / 可信反向代理」后，当前管理员是否仍能访问管理端 */
	const configGuard = (req) => (next) => {
		const sec = { ...config.security, adminAllow: next["security.adminAllow"], trustProxy: next["security.trustProxy"], lanNetworks: next["security.lanNetworks"] };
		const info = signaling.resolveClient(req, false, sec);
		if (ipInList(sec.adminAllow, info.ip) === false) throw httpErr(409, `保存后你当前的地址 ${info.ip} 将无法访问管理端：请把它（或所在网段）加入「管理端允许网段」，或检查「可信反向代理」`);
	};
	const auditConfig = (req, action, changes) => {
		if (changes.length) audit(req, action, changes.map((c) => c.key).join(","), { changes: changes.map(({ key, from, to, apply }) => ({ key, from, to, apply })) });
	};
	router.get("/api/v1/config", async (req, res) => sendJson(res, 200, configCenter.view()), { role: "admin" });
	router.put(
		"/api/v1/config",
		async (req, res, { body }) => {
			const r = configCenter.update(body?.values, { rev: body?.rev, by: req.user.username, guard: configGuard(req) });
			auditConfig(req, "config.update", r.changes);
			sendJson(res, 200, { ...configCenter.view(), changes: r.changes });
		},
		{ role: "admin", noToken: true }
	);
	router.post(
		"/api/v1/config/reset",
		async (req, res, { body }) => {
			const r = configCenter.reset(body?.keys, { rev: body?.rev, by: req.user.username, guard: configGuard(req) });
			auditConfig(req, "config.reset", r.changes);
			sendJson(res, 200, { ...configCenter.view(), changes: r.changes });
		},
		{ role: "admin", noToken: true }
	);
	router.post(
		"/api/v1/alerts/test",
		async (req, res) => {
			const cfg = settings.get().alerts || {};
			if (!cfg.webhook) throw httpErr(400, "请先填写并保存 Webhook 地址");
			try {
				await alerts.post(cfg.webhook, cfg.format === "feishu" ? { msg_type: "text", content: { text: "【云渲染管理平台】告警测试消息" } } : cfg.format === "generic" ? { event: "test", title: "告警测试", text: "这是一条测试消息", time: Date.now() } : { msgtype: "text", text: { content: "【云渲染管理平台】告警测试消息" } });
			} catch (e) {
				throw httpErr(502, `推送失败：${e.message}`);
			}
			sendJson(res, 200, { ok: true });
		},
		{ role: "admin" }
	);
	router.get("/api/v1/logs", async (req, res, { query }) => sendJson(res, 200, log.recent ? log.recent({ level: query.level, q: query.q, after: +query.after || 0, limit: Math.min(2000, +query.limit || 500) }) : []), { role: "admin" });
	router.get(
		"/api/v1/backup",
		async (req, res) => {
			const machines = store.listMachines().map(({ id, name, enabled, max_instances, tags, gpus_override }) => ({ id, name, enabled, max_instances, tags, gpus_override }));
			const programs = store.listPrograms().map(({ created_at, updated_at, ...p }) => p);
			audit(req, "backup.export");
			sendJson(res, 200, { kind: "ps-platform-backup", version, exportedAt: Date.now(), programs, machines, settings: settings.view(), config: configCenter.exportValues() }, { "Content-Disposition": `attachment; filename="ps-platform-backup-${new Date().toISOString().slice(0, 10)}.json"` });
		},
		{ role: "admin" }
	);
	router.post(
		"/api/v1/restore",
		async (req, res, { body }) => {
			if (body?.kind !== "ps-platform-backup") throw httpErr(400, "不是有效的备份文件");
			const result = { programs: 0, machines: 0, settings: false, config: 0, configSkipped: [] };
			let configChanges = [];
			if (!Array.isArray(body.programs || []) || !Array.isArray(body.machines || [])) throw httpErr(400, "备份文件格式错误");
			// 整体在一个事务内导入：任何一项校验失败都不会留下"导入一半"的状态
			try {
				store.transaction(() => {
				for (const p of body.programs || []) {
					if (store.getProgram(p.id)) store.updateProgram(p.id, p);
					else store.createProgram(p);
					result.programs++;
				}
				for (const m of body.machines || []) {
					if (typeof m?.id !== "string" || !/^[a-z0-9_-]{1,48}$/.test(m.id)) throw httpErr(400, `机器 ID 不合法：${m?.id}`);
					if (!store.getMachine(m.id)) store.touchMachine(m.id, { host: "", name: m.name, info: {} });
					store.updateMachine(m.id, m);
					result.machines++;
				}
				if (body.settings) {
					settings.update(body.settings);
					result.settings = true;
				}
				if (body.config && typeof body.config === "object") {
					const r = configCenter.importValues(body.config, { by: req.user.username, guard: configGuard(req) });
					configChanges = r.changes;
					result.config = r.changes.length;
					result.configSkipped = r.skipped; // 环境变量锁定或本版本不认识的项
				}
				});
			} catch (e) {
				configCenter.load(); // 事务回滚：系统参数的内存状态与数据库重新同步
				throw e;
			}
			auditConfig(req, "config.update", configChanges);
			scheduler.loadPrograms();
			audit(req, "backup.restore", "", result);
			sendJson(res, 200, result);
		},
		{ role: "admin", noToken: true, bodyLimit: 8 << 20 }
	);
	router.get("/api/v1/audit", async (req, res, { query }) => sendJson(res, 200, store.listAudit(query)), { role: "admin" });
	router.get("/api/v1/system", async (req, res) => sendJson(res, 200, ctx.systemInfo()), { role: "viewer" });
	// 部署自检（服务器端）；返回的 ice 含 10 分钟有效的 TURN 凭据，供管理端在浏览器中再测一次外网连通性
	router.get("/api/v1/diagnostics", async (req, res) => sendJson(res, 200, await runDiagnostics({ settings, config, agents, store, turnStats: ctx.getTurnStats?.() })), { role: "admin" });

	/* ------------------------------------------------------------- 工具接口（兼容企业版） */
	const tool = (fn) => async (req, res, { body }) => {
		try {
			sendJson(res, 200, fn(body));
		} catch (e) {
			// 与企业版一致：业务错误返回 200 + status=-1；参数缺失返回 400
			if (e.status === 400) return sendJson(res, 400, { error: e.message });
			sendJson(res, 200, { status: -1, message: e.message });
		}
	};
	for (const p of ["/api/v1/tools/pathfinder", "/api/pathfinder"]) router.post(p, tool(pathfind), { role: "viewer", tool: true, bodyLimit: 16 << 20 });
	for (const p of ["/api/v1/tools/coordinate", "/api/coordinatecovert"]) router.post(p, tool(coordinateConvert), { role: "viewer", tool: true, bodyLimit: 8 << 20 });

	/* ------------------------------------------------------------- 公开接口 */
	router.get(
		"/api/v1/public/programs",
		async (req, res) =>
			sendJson(
				res,
				200,
				store
					.listPrograms()
					.filter((p) => p.enabled && p.public)
					.map((p) => ({ id: p.id, name: p.name, description: p.description, requireToken: p.require_token }))
			),
		{ public: true, playerSafe: true }
	);
}

module.exports = { registerApi };
