import { html, api, run, Card, Icon, useState, useEffect, AsyncButton } from "../lib.js";

/**
 * 部署自检：服务器端检查（/diagnostics）+ 在当前浏览器中再测一次（外网视角）：
 *   观众入口能否连通（wss 信令）、每个 TURN 地址能否分配到中继（真实的 TURN Allocate）。
 */
const TONE = { ok: ["checkCircle", "ok"], warn: ["alert", "warn"], bad: ["xCircle", "bad"], run: [null, "run"], skip: ["info", "skip"] };

function wsUrl(base) {
	const u = new URL(base);
	return `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}/play/selfcheck?selfcheck=1`;
}

/** 观众入口：wss 连通且平台返回 selfcheck 响应 */
function probeEntry(base, ms = 8000) {
	return new Promise((resolve) => {
		let ws;
		const t = setTimeout(() => (ws?.close(), resolve({ ok: false, detail: "连接超时" })), ms);
		try {
			ws = new WebSocket(wsUrl(base), "peer-stream");
		} catch (e) {
			clearTimeout(t);
			return resolve({ ok: false, detail: e.message });
		}
		ws.onmessage = (e) => {
			try {
				const m = JSON.parse(e.data);
				if (m.type === "selfcheck") {
					clearTimeout(t);
					ws.close();
					resolve({ ok: true, info: m });
				}
			} catch {}
		};
		ws.onclose = () => (clearTimeout(t), resolve({ ok: false, detail: "无法连接（端口未放行、证书不受信任或反向代理不支持 WebSocket）" }));
	});
}

/** TURN：只用这一个地址、只要中继候选，能拿到 relay 候选即 TURN 分配成功 */
async function probeTurn(server, url, ms = 9000) {
	const pc = new RTCPeerConnection({ iceServers: [{ urls: [url], username: server.username, credential: server.credential }], iceTransportPolicy: "relay" });
	try {
		pc.createDataChannel("selfcheck");
		const got = new Promise((resolve) => {
			const t = setTimeout(() => resolve(false), ms);
			pc.onicecandidate = (e) => {
				if (e.candidate && / typ relay /.test(e.candidate.candidate)) (clearTimeout(t), resolve(true));
				else if (!e.candidate) (clearTimeout(t), resolve(false));
			};
		});
		await pc.setLocalDescription(await pc.createOffer());
		return await got;
	} catch {
		return false;
	} finally {
		pc.close();
	}
}

const portOf = (url) => +(/:(\d+)(\?|$)/.exec(url)?.[1] || 0);

export function SelfCheck({ onSettingsChanged }) {
	const [srv, setSrv] = useState(null);
	const [web, setWeb] = useState([]);
	const [busy, setBusy] = useState(false);
	const [at, setAt] = useState(0);

	const runAll = async () => {
		setBusy(true);
		setWeb([]);
		try {
			const r = await api("GET", "/diagnostics");
			setSrv(r);
			const rows = [];
			const push = (row) => (rows.push(row), setWeb([...rows]));
			if (r.base) {
				const e = await probeEntry(r.base);
				const i = e.info;
				push({ id: "entry", label: "观众入口", status: e.ok ? "ok" : "bad", detail: e.ok ? `${r.base} 可连通；平台识别到你的地址 ${i.ip}（${i.external ? "外网" : "内网"}）` : `${r.base}：${e.detail}` });
			} else push({ id: "entry", label: "观众入口", status: "skip", detail: "先填写对外访问地址" });
			for (const s of r.ice || [])
				for (const u of [].concat(s.urls || []).filter((x) => /^turns?:/i.test(x))) {
					const okSrv = r.checks.find((c) => c.id === `turn:${u}`);
					const id = `web:${u}`;
					push({ id, label: `TURN ${u.replace(/\?transport=tcp$/i, "")}`, status: "run", detail: "测试中…" });
					const ok = await probeTurn(s, u);
					rows[rows.findIndex((x) => x.id === id)] = {
						id,
						label: `TURN ${u.replace(/\?transport=tcp$/i, "")}`,
						status: ok ? "ok" : "bad",
						detail: ok ? "可分配中继（视频可经此地址传输）" : okSrv?.status === "ok" ? `服务器本机正常但这里连不上：在防火墙 / 安全组（含 1Panel）放行 TCP ${portOf(u)}` : okSrv?.fix === "directTurn" ? "经过 HTTP 反向代理，无法传输视频" : /^turns:/i.test(u) ? "失败（turns: 需要受信任的证书）" : "无法分配中继",
					};
					setWeb([...rows]);
				}
			// 浏览器会同时尝试所有地址：有一个能用即可播放，其余失败的降为提示
			if (rows.some((x) => x.id.startsWith("web:") && x.status === "ok"))
				for (const x of rows) if (x.id.startsWith("web:") && x.status === "bad") Object.assign(x, { status: "warn", detail: `${x.detail}（另有可用地址）` });
			setWeb([...rows]);
			setAt(Date.now());
		} catch (e) {
			run(async () => {
				throw e;
			});
		} finally {
			setBusy(false);
		}
	};
	useEffect(() => {
		runAll();
	}, []);

	const fixed = () => (onSettingsChanged?.(), runAll());
	const counts = [...(srv?.checks || []), ...web].reduce((m, c) => ((m[c.status] = (m[c.status] || 0) + 1), m), {});
	const webOk = web.some((w) => w.id.startsWith("web:") && w.status === "ok");
	const webDone = !busy && web.length;

	return html`
		<div class="chk-summary">
			${busy ? html`<span class="spin"></span><span>检测中…</span>` : counts.bad ? html`<${Icon} name="xCircle" /><b>${counts.bad} 项需要处理</b>` : counts.warn ? html`<${Icon} name="alert" /><b>${counts.warn} 项建议处理</b>` : srv ? html`<${Icon} name="checkCircle" /><b>全部通过</b>` : null}
			${webDone && !webOk && srv?.ice?.length ? html`<span class="chk-chip bad">外网观众可能看不到画面</span>` : null}
			<span class="faint small">${at ? new Date(at).toLocaleTimeString() : ""}</span>
			<${AsyncButton} class="ghost" disabled=${busy} onClick=${runAll}><${Icon} name="refresh" />重新检测<//>
		</div>
		<${Card} title="服务器">
			${srv ? html`<div class="chk-list">${srv.checks.map((c) => html`<${Row} c=${c} srv=${srv} onFixed=${fixed} />`)}</div>` : html`<div class="boot"><span class="spin"></span> 检测中…</div>`}
		<//>
		<${Card} title="本机浏览器" extra=${html`<span class="faint small" title="从你现在所在的网络访问观众入口与 TURN。在外网电脑上打开本页，结果即外网观众的情况">外网视角 ⓘ</span>`}>
			${web.length ? html`<div class="chk-list">${web.map((c) => html`<${Row} c=${c} srv=${srv} onFixed=${fixed} />`)}</div>` : html`<div class="faint small">${busy ? "等待服务器检测完成…" : "—"}</div>`}
		<//>
	`;
}

function Row({ c, srv, onFixed }) {
	const [icon, tone] = TONE[c.status] || TONE.skip;
	return html`<div class="chk-row ${tone}">
		<span class="chk-ico">${icon ? html`<${Icon} name=${icon} />` : html`<span class="spin"></span>`}</span>
		<div class="chk-main">
			<div class="chk-label">${c.label}</div>
			<div class="chk-detail">${c.detail}</div>
			${c.fix === "publicUrl" && html`<${FixPublicUrl} current=${srv?.base} onDone=${onFixed} />`}
			${c.fix === "directTurn" && c.status === "bad" && html`<${FixDirectTurn} onDone=${onFixed} />`}
		</div>
		${c.link && html`<a class="btn ghost sm" href=${c.link}>去处理</a>`}
	</div>`;
}

function FixPublicUrl({ current, onDone }) {
	const [v, setV] = useState(current || location.origin);
	const save = async () => {
		if (await run(() => api("PUT", "/settings", { publicBaseUrl: v.trim().replace(/\/+$/, "") }), "已保存对外访问地址")) onDone();
	};
	return html`<div class="chk-fix">
		<input value=${v} placeholder="https://ue.example.com" onInput=${(e) => setV(e.target.value)} />
		<${AsyncButton} class="primary sm" disabled=${!/^https?:\/\/[^/\s]+\/?$/.test(v.trim())} onClick=${save}>保存<//>
	</div>`;
}

/** 前置 HTTP 反代挡住 TURN：给观众增加一个直连网关多路复用端口的 TURN 地址 */
function FixDirectTurn({ onDone }) {
	const [port, setPort] = useState("");
	const add = async () => {
		const p = +port;
		const ok = await run(async () => {
			const s = await api("GET", "/settings");
			const id = `direct${p}`;
			const servers = (s.turn.servers || []).filter((x) => x.id !== id);
			servers.push({ id, name: `直连 TCP ${p}`, urls: [`turn:{host}:${p}?transport=tcp`], secret: "@builtin", scope: "player", audience: "all", enable: true });
			return api("PUT", "/settings", { turn: { servers } });
		}, `已添加 turn:{host}:${p}，请确认防火墙已放行 TCP ${p}`);
		if (ok) onDone();
	};
	return html`<div class="chk-fix">
		<input type="number" min="1" max="65535" value=${port} placeholder="网关对外端口，如 9443" title="网关 nginx 的对外端口（MUX_PORT），需在防火墙放行" onInput=${(e) => setPort(e.target.value)} />
		<${AsyncButton} class="primary sm" disabled=${!(+port > 0 && +port < 65536)} onClick=${add}>添加直连 TURN<//>
	</div>`;
}
