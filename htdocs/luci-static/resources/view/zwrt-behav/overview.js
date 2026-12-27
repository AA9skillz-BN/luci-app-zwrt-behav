'use strict';
'require view';
'require rpc';
'require ui';

/*
 * ZWRT Client Behavior, Rate Limit & Traffic Quota Center
 * Pure nftables + tc HTB enforcement (zero kmod-oaf / zero iptables bloat)
 * SPDX-License-Identifier: MIT
 */

var callOverview = rpc.declare({
	object: 'luci.zwrt_behav',
	method: 'overview',
	expect: {}
});

var callSaveGlobal = rpc.declare({
	object: 'luci.zwrt_behav',
	method: 'save_global',
	params: [ 'enabled', 'lan_dev', 'total_dl_mbps' ],
	expect: {}
});

var callSaveDevice = rpc.declare({
	object: 'luci.zwrt_behav',
	method: 'save_device',
	params: [ 'mac', 'name', 'enabled', 'blocked', 'down_kbps', 'up_kbps', 'sched_enabled', 'sched_start', 'sched_end', 'sched_days', 'sched_slots', 'quota_mb', 'quota_period' ],
	expect: {}
});

var callToggleBlock = rpc.declare({
	object: 'luci.zwrt_behav',
	method: 'toggle_block',
	params: [ 'mac', 'blocked', 'name' ],
	expect: {}
});

var callDeleteDevice = rpc.declare({
	object: 'luci.zwrt_behav',
	method: 'delete_device',
	params: [ 'mac' ],
	expect: {}
});

var callResetQuota = rpc.declare({
	object: 'luci.zwrt_behav',
	method: 'reset_quota',
	params: [ 'mac' ],
	expect: {}
});

var WEEK_LABELS = [
	{ id: '1', lbl: '一' },
	{ id: '2', lbl: '二' },
	{ id: '3', lbl: '三' },
	{ id: '4', lbl: '四' },
	{ id: '5', lbl: '五' },
	{ id: '6', lbl: '六' },
	{ id: '7', lbl: '日' }
];

function fmtBytes(n) {
	n = Number(n || 0);
	if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
	if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
	if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
	return n + ' B';
}

function fmtSpeed(kbps) {
	kbps = Number(kbps || 0);
	if (kbps <= 0) return '不限';
	if (kbps >= 1000) return (kbps / 1000).toFixed(kbps % 1000 === 0 ? 0 : 1) + ' Mbps';
	return kbps + ' kbps';
}

function reasonBadge(reason) {
	if (reason === 'manual') return { cls: 'is-bad', text: '手动阻断' };
	if (reason === 'schedule') return { cls: 'is-warn', text: '时段断网中' };
	if (reason === 'quota') return { cls: 'is-bad', text: '流量超额' };
	return { cls: 'is-ok', text: '放行中' };
}

function escHtml(s) {
	return String(s == null ? '' : s)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function pad2(n) {
	n = Math.max(0, Math.floor(Number(n || 0)));
	return n < 10 ? ('0' + n) : String(n);
}

function parseHHMM(s) {
	var m = String(s || '').match(/^(\d{2}):(\d{2})$/);
	if (!m) return 0;
	var h = Number(m[1]);
	var mn = Number(m[2]);
	if (h < 0 || h > 23 || mn < 0 || mn > 59) return 0;
	return h * 60 + mn;
}

function computeHourMask(startHHMM, endHHMM, enabled) {
	var mask = [];
	for (var h = 0; h < 24; h++) mask.push(false);
	if (!enabled) return mask;
	var sMin = parseHHMM(startHHMM);
	var eMin = parseHHMM(endHHMM);
	if (sMin === eMin) return mask;
	for (var i = 0; i < 24; i++) {
		var mid = i * 60 + 30;
		mask[i] = (sMin < eMin) ? (mid >= sMin && mid < eMin) : (mid >= sMin || mid < eMin);
	}
	return mask;
}

function parseSchedSlots(slotsStr, fallbackStart, fallbackEnd, fallbackDays) {
	var out = [];
	var raw = String(slotsStr || '').trim();
	if (raw) {
		var parts = raw.split(';');
		for (var i = 0; i < parts.length && out.length < 4; i++) {
			var m = parts[i].trim().match(/^(\d{2}:\d{2})-(\d{2}:\d{2})@([1-7](?:,[1-7])*)$/);
			if (m && m[1] !== m[2]) {
				out.push({ start: m[1], end: m[2], days: m[3] });
			}
		}
	}
	if (!out.length) {
		out.push({
			start: fallbackStart || '23:00',
			end: fallbackEnd || '07:00',
			days: fallbackDays || '1,2,3,4,5,6,7'
		});
	}
	return out;
}

function computeMultiSlotMask(slots, dow, enabled) {
	var mask = [];
	for (var h = 0; h < 24; h++) mask.push(false);
	if (!enabled || !Array.isArray(slots)) return mask;
	var dowStr = String(dow || 1);
	for (var i = 0; i < slots.length; i++) {
		var sl = slots[i];
		if (!sl) continue;
		var days = String(sl.days || '1,2,3,4,5,6,7').split(',');
		if (days.indexOf(dowStr) < 0) continue;
		var sub = computeHourMask(sl.start, sl.end, true);
		for (var k = 0; k < 24; k++) {
			if (sub[k]) mask[k] = true;
		}
	}
	return mask;
}

function findCircularRuns(mask) {
	var runs = [];
	var anyFalse = -1;
	for (var i = 0; i < 24; i++) {
		if (!mask[i]) { anyFalse = i; break; }
	}
	if (anyFalse === -1) return [ { start: 0, len: 24 } ];
	var inRun = false;
	var rStart = 0;
	var rLen = 0;
	for (var step = 0; step < 24; step++) {
		var h = (anyFalse + step) % 24;
		if (mask[h]) {
			if (!inRun) { inRun = true; rStart = h; rLen = 1; }
			else rLen++;
		} else if (inRun) {
			runs.push({ start: rStart, len: rLen });
			inRun = false;
		}
	}
	if (inRun) runs.push({ start: rStart, len: rLen });
	return runs;
}

function toggleScheduleHour(curEnabled, curStart, curEnd, clickedHour) {
	var h = ((Math.floor(Number(clickedHour || 0)) % 24) + 24) % 24;
	var mask = computeHourMask(curStart, curEnd, !!curEnabled);
	var curRuns = findCircularRuns(mask);

	if (!curEnabled || curRuns.length === 0) {
		return {
			sched_enabled: true,
			sched_start: pad2(h) + ':00',
			sched_end: pad2((h + 1) % 24) + ':00',
			clamped_24h: false
		};
	}

	var wasOn = mask[h];
	var next = mask.slice();
	next[h] = !wasOn;
	var runs = findCircularRuns(next);

	if (runs.length === 0) {
		return { sched_enabled: false, sched_start: curStart || '23:00', sched_end: curEnd || '07:00', clamped_24h: false };
	}
	if (runs.length === 1 && runs[0].len === 24) {
		return { sched_enabled: true, sched_start: curStart, sched_end: curEnd, clamped_24h: true };
	}
	if (runs.length === 1) {
		return {
			sched_enabled: true,
			sched_start: pad2(runs[0].start) + ':00',
			sched_end: pad2((runs[0].start + runs[0].len) % 24) + ':00',
			clamped_24h: false
		};
	}

	if (!wasOn) {
		var orig = curRuns[0];
		var origStart = orig.start;
		var origEnd = (orig.start + orig.len) % 24;
		var distAfterEnd = (h - origEnd + 24) % 24;
		var distBeforeStart = (origStart - h + 24) % 24;
		var newStart, newLen;
		if (distAfterEnd < distBeforeStart) {
			newStart = origStart;
			newLen = orig.len + distAfterEnd + 1;
		} else {
			newStart = h;
			newLen = orig.len + distBeforeStart;
		}
		if (newLen >= 24) {
			return { sched_enabled: true, sched_start: curStart, sched_end: curEnd, clamped_24h: true };
		}
		return {
			sched_enabled: true,
			sched_start: pad2(newStart) + ':00',
			sched_end: pad2((newStart + newLen) % 24) + ':00',
			clamped_24h: false
		};
	}

	var best = runs[0];
	for (var r = 1; r < runs.length; r++) {
		if (runs[r].len > best.len) best = runs[r];
	}
	return {
		sched_enabled: true,
		sched_start: pad2(best.start) + ':00',
		sched_end: pad2((best.start + best.len) % 24) + ':00',
		clamped_24h: false
	};
}

function buildQuotaRingSvg(usedBytes, quotaMb, period) {
	var totalBytes = Math.max(0, Number(quotaMb || 0)) * 1048576;
	var used = Math.max(0, Number(usedBytes || 0));
	var pct = totalBytes > 0 ? Math.min(100, Math.round((used / totalBytes) * 100)) : 0;
	var tone = pct >= 90 ? 'is-bad' : (pct >= 75 ? 'is-warn' : 'is-ok');
	var r = 17;
	var C = 2 * Math.PI * r;
	var dash = (pct / 100) * C;
	var gap = Math.max(0, C - dash);
	var pLbl = period === 'monthly' ? '月配额' : '日配额';
	var aria = pLbl + ' 已用 ' + fmtBytes(used) + ' / ' + (quotaMb / 1024).toFixed(1) + ' GB (' + pct + '%)';

	return '<svg class="zb-qring ' + tone + '" viewBox="0 0 44 44" width="44" height="44" role="img" aria-label="' + escHtml(aria) + '">' +
		'<circle class="zb-qring-track" cx="22" cy="22" r="' + r + '" fill="none" stroke-width="4.2"/>' +
		'<circle class="zb-qring-arc" cx="22" cy="22" r="' + r + '" fill="none" stroke-width="4.2" stroke-linecap="round" ' +
		'stroke-dasharray="' + dash.toFixed(2) + ' ' + gap.toFixed(2) + '" transform="rotate(-90 22 22)"/>' +
		'<text class="zb-qring-txt" x="22" y="25.5" text-anchor="middle">' + pct + '%</text>' +
		'</svg>';
}

return view.extend({
	parseHHMM: parseHHMM,
	computeHourMask: computeHourMask,
	parseSchedSlots: parseSchedSlots,
	computeMultiSlotMask: computeMultiSlotMask,
	toggleScheduleHour: toggleScheduleHour,
	buildQuotaRingSvg: buildQuotaRingSvg,

	load: function() {
		return callOverview().catch(function() { return { ok: false, global: {}, devices: [] }; });
	},

	render: function(initial) {
		if (!document.getElementById('zwrt-behav-css')) {
			var link = document.createElement('link');
			link.id = 'zwrt-behav-css';
			link.rel = 'stylesheet';
			link.href = L.resource('view/zwrt-behav/overview.css') + '?v=1.2.0';
			document.head.appendChild(link);
		}

		var state = initial || { global: { enabled: true, lan_dev: 'br-lan', total_dl_mbps: 1000 }, devices: [], tc_warning: '' };
		var filter = 'all';
		var search = '';
		var pendingSched = {};
		var ganttExpanded = false;

		var root = E('div', { 'class': 'zb-page' });
		var tcWarnHost = E('div', { 'class': 'zb-tc-warn', 'hidden': 'hidden' }, '');
		var kpiHost = E('section', { 'class': 'zb-kpis' });
		var ganttHost = E('section', { 'class': 'zb-gantt-panel' });
		var listHost = E('section', { 'class': 'zb-list' });

		function reload() {
			return callOverview().then(function(fresh) {
				if (fresh && fresh.ok) {
					state = fresh;
					paint();
				}
			});
		}

		function openEditModal(dev) {
			dev = dev || {
				mac: '', name: '', enabled: true, blocked: false,
				down_kbps: 0, up_kbps: 0,
				sched_enabled: false, sched_start: '23:00', sched_end: '07:00', sched_days: '1,2,3,4,5,6,7', sched_slots: '',
				quota_mb: 0, quota_period: 'daily'
			};

			var macInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': dev.mac, 'placeholder': 'aa:bb:cc:dd:ee:ff', 'disabled': dev.mac ? 'disabled' : null });
			var nameInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': dev.name || '', 'placeholder': '设备备注名称' });
			var downInp = E('input', { 'type': 'number', 'class': 'cbi-input-text', 'min': '0', 'max': '10000', 'step': '1', 'value': String(Math.round((dev.down_kbps || 0) / 1000)) });
			var upInp = E('input', { 'type': 'number', 'class': 'cbi-input-text', 'min': '0', 'max': '10000', 'step': '1', 'value': String(Math.round((dev.up_kbps || 0) / 1000)) });
			var blkCb = E('input', { 'type': 'checkbox', 'checked': dev.blocked ? 'checked' : null });
			var schedCb = E('input', { 'type': 'checkbox', 'checked': dev.sched_enabled ? 'checked' : null });
			var initSlots = parseSchedSlots(dev.sched_slots, dev.sched_start, dev.sched_end, dev.sched_days);
			var sStart = E('input', { 'type': 'time', 'class': 'cbi-input-text', 'value': initSlots[0].start || '23:00' });
			var sEnd = E('input', { 'type': 'time', 'class': 'cbi-input-text', 'value': initSlots[0].end || '07:00' });
			var selectedDays = {};
			String(initSlots[0].days || '1,2,3,4,5,6,7').split(',').forEach(function(d) { if (d) selectedDays[d] = true; });
			var extraSlots = initSlots.slice(1);
			var extraSlotsHost = E('div', { 'class': 'zb-extra-slots' });

			var dayChips = WEEK_LABELS.map(function(w) {
				var btn = E('button', {
					'type': 'button',
					'class': 'zb-day-chip' + (selectedDays[w.id] ? ' is-on' : ''),
					'click': function() {
						selectedDays[w.id] = !selectedDays[w.id];
						btn.classList.toggle('is-on', !!selectedDays[w.id]);
					}
				}, '周' + w.lbl);
				return btn;
			});

			function syncDayChips() {
				WEEK_LABELS.forEach(function(w, idx) {
					if (dayChips[idx]) dayChips[idx].classList.toggle('is-on', !!selectedDays[w.id]);
				});
			}

			function renderExtraSlots() {
				extraSlotsHost.innerHTML = '';
				extraSlots.forEach(function(sl, idx) {
					var exS = E('input', { 'type': 'time', 'class': 'cbi-input-text', 'value': sl.start || '23:00' });
					var exE = E('input', { 'type': 'time', 'class': 'cbi-input-text', 'value': sl.end || '07:00' });
					var exD = E('select', { 'class': 'cbi-input-select' }, [
						E('option', { 'value': '1,2,3,4,5,6,7', 'selected': sl.days === '1,2,3,4,5,6,7' ? 'selected' : null }, '每天'),
						E('option', { 'value': '1,2,3,4,5', 'selected': sl.days === '1,2,3,4,5' ? 'selected' : null }, '工作日 (一–五)'),
						E('option', { 'value': '6,7', 'selected': sl.days === '6,7' ? 'selected' : null }, '周末 (六–日)')
					]);
					if (sl.days !== '1,2,3,4,5,6,7' && sl.days !== '1,2,3,4,5' && sl.days !== '6,7') {
						exD.appendChild(E('option', { 'value': sl.days, 'selected': 'selected' }, '周 ' + sl.days));
					}
					exS.addEventListener('input', function() { sl.start = (exS.value || '23:00').slice(0, 5); });
					exE.addEventListener('input', function() { sl.end = (exE.value || '07:00').slice(0, 5); });
					exD.addEventListener('change', function() { sl.days = exD.value; });
					extraSlotsHost.appendChild(E('div', { 'class': 'zb-slot-row' }, [
						E('span', { 'class': 'zb-slot-idx' }, '时段 ' + (idx + 2)),
						exS, E('span', {}, '至'), exE, exD,
						E('button', {
							'type': 'button',
							'class': 'btn',
							'click': function() { extraSlots.splice(idx, 1); renderExtraSlots(); }
						}, '删除')
					]));
				});
			}
			renderExtraSlots();

			var addSlotBtn = E('button', {
				'type': 'button',
				'class': 'btn',
				'click': function() {
					if (extraSlots.length >= 3) {
						msgEl.textContent = '单设备最多支持 4 个独立断网时间槽';
						return;
					}
					schedCb.checked = true;
					extraSlots.push({ start: '23:30', end: '08:00', days: '6,7' });
					renderExtraSlots();
					paintModalGantt();
				}
			}, '+ 追加时间槽（最多 4 组）');

			var modalGantt = E('div', { 'class': 'zb-modal-gantt' });
			function paintModalGantt() {
				var mask = computeHourMask((sStart.value || '23:00').slice(0, 5), (sEnd.value || '07:00').slice(0, 5), !!schedCb.checked);
				modalGantt.innerHTML = '';
				for (var mh = 0; mh < 24; mh++) {
					(function(hr) {
						var on = mask[hr];
						modalGantt.appendChild(E('button', {
							'type': 'button',
							'class': 'zb-g-cell ' + (on ? 'is-block' : 'is-allow'),
							'aria-pressed': on ? 'true' : 'false',
							'aria-label': pad2(hr) + ':00–' + pad2((hr + 1) % 24) + ':00 ' + (on ? '断网' : '放行'),
							'title': pad2(hr) + ':00',
							'click': function() {
								var res = toggleScheduleHour(!!schedCb.checked, (sStart.value || '23:00').slice(0, 5), (sEnd.value || '07:00').slice(0, 5), hr);
								if (res.clamped_24h) {
									msgEl.textContent = '分时段计划最多覆盖 23 小时；全天断网请勾选「立即手动禁止此设备联网」';
									return;
								}
								msgEl.textContent = '';
								schedCb.checked = !!res.sched_enabled;
								sStart.value = res.sched_start;
								sEnd.value = res.sched_end;
								paintModalGantt();
							}
						}, (hr % 6 === 0) ? pad2(hr) : ''));
					})(mh);
				}
			}
			schedCb.addEventListener('change', paintModalGantt);
			sStart.addEventListener('input', paintModalGantt);
			sEnd.addEventListener('input', paintModalGantt);
			paintModalGantt();

			var quotaGbInp = E('input', { 'type': 'number', 'class': 'cbi-input-text', 'min': '0', 'max': '10000', 'step': '0.5', 'value': String(dev.quota_mb ? +(dev.quota_mb / 1024).toFixed(2) : 0) });
			var periodSel = E('select', { 'class': 'cbi-input-select' }, [
				E('option', { 'value': 'daily', 'selected': dev.quota_period !== 'monthly' ? 'selected' : null }, '每日自动重置'),
				E('option', { 'value': 'monthly', 'selected': dev.quota_period === 'monthly' ? 'selected' : null }, '每月自动重置')
			]);
			var msgEl = E('div', { 'class': 'zb-msg' }, '');

			var roleTemplates = [
				{ lbl: '儿童学习', dn: 20, up: 5, quotaGb: 5, period: 'daily', sched: true, s: '21:30', e: '07:00', d: '1,2,3,4,5', extra: [ { start: '23:00', end: '07:30', days: '6,7' } ] },
				{ lbl: '访客限速', dn: 30, up: 10, quotaGb: 10, period: 'daily', sched: false, s: '23:00', e: '07:00', d: '1,2,3,4,5,6,7', extra: [] },
				{ lbl: '夜间睡眠', dn: 0, up: 0, quotaGb: 0, period: 'daily', sched: true, s: '23:00', e: '07:00', d: '1,2,3,4,5,6,7', extra: [] },
				{ lbl: '工作日专注', dn: 50, up: 20, quotaGb: 0, period: 'daily', sched: true, s: '09:00', e: '18:00', d: '1,2,3,4,5', extra: [] }
			].map(function(tpl) {
				return E('button', {
					'type': 'button',
					'class': 'zb-preset-btn',
					'click': function() {
						downInp.value = String(tpl.dn);
						upInp.value = String(tpl.up);
						quotaGbInp.value = String(tpl.quotaGb);
						periodSel.value = tpl.period;
						schedCb.checked = !!tpl.sched;
						sStart.value = tpl.s;
						sEnd.value = tpl.e;
						selectedDays = {};
						tpl.d.split(',').forEach(function(id) { selectedDays[id] = true; });
						syncDayChips();
						extraSlots = tpl.extra.map(function(x) { return { start: x.start, end: x.end, days: x.days }; });
						renderExtraSlots();
						paintModalGantt();
						msgEl.textContent = '';
					}
				}, tpl.lbl);
			});

			var speedPresets = [0, 10, 20, 50, 100].map(function(mbps) {
				return E('button', {
					'type': 'button',
					'class': 'zb-preset-btn',
					'click': function() {
						downInp.value = String(mbps);
						upInp.value = String(mbps > 0 ? Math.max(2, Math.round(mbps / 2)) : 0);
					}
				}, mbps === 0 ? '不限速' : (mbps + 'M'));
			});

			var saveBtn = E('button', {
				'type': 'button',
				'class': 'btn cbi-button-apply',
				'click': function() {
					var mac = (macInp.value || '').trim().toLowerCase();
					if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) {
						msgEl.textContent = '请输入合法的 MAC 地址（例如 aa:bb:cc:dd:ee:ff）';
						return;
					}
					var daysArr = WEEK_LABELS.filter(function(w) { return !!selectedDays[w.id]; }).map(function(w) { return w.id; });
					if (!daysArr.length) daysArr = ['1','2','3','4','5','6','7'];
					var s1Start = (sStart.value || '23:00').slice(0, 5);
					var s1End = (sEnd.value || '07:00').slice(0, 5);
					var s1Days = daysArr.join(',');
					var slotsList = [];
					if (extraSlots.length > 0) {
						slotsList.push(s1Start + '-' + s1End + '@' + s1Days);
						for (var ei = 0; ei < extraSlots.length; ei++) {
							var es = extraSlots[ei];
							if (es.start === es.end) {
								msgEl.textContent = '时段 ' + (ei + 2) + ' 的起止时间不能相同';
								return;
							}
							slotsList.push(es.start + '-' + es.end + '@' + (es.days || '1,2,3,4,5,6,7'));
						}
					}
					var dnKbps = Math.max(0, Math.round(Number(downInp.value || 0) * 1000));
					var upKbps = Math.max(0, Math.round(Number(upInp.value || 0) * 1000));
					var qMb = Math.max(0, Math.round(Number(quotaGbInp.value || 0) * 1024));

					saveBtn.disabled = true;
					saveBtn.textContent = '应用中…';
					callSaveDevice(
						mac,
						(nameInp.value || '').trim(),
						true,
						!!blkCb.checked,
						dnKbps,
						upKbps,
						!!schedCb.checked,
						s1Start,
						s1End,
						s1Days,
						slotsList.join(';'),
						qMb,
						periodSel.value
					).then(function(res) {
						if (!res || !res.ok) {
							saveBtn.disabled = false;
							saveBtn.textContent = '保存并生效';
							msgEl.textContent = '保存失败：' + ((res && res.error) || '参数错误');
							return;
						}
						ui.hideModal();
						delete pendingSched[mac];
						if (window.zwToast) window.zwToast('终端管控策略已写入 nftables / tc', 'ok');
						reload();
					});
				}
			}, '保存并生效');

			ui.showModal('终端限速与行为管控', [
				E('div', { 'class': 'zb-form' }, [
					E('div', { 'class': 'zb-grid-2' }, [
						E('div', { 'class': 'zb-field' }, [ E('label', {}, 'MAC 地址'), macInp ]),
						E('div', { 'class': 'zb-field' }, [ E('label', {}, '设备名称'), nameInp ])
					]),
					E('div', { 'class': 'zb-field' }, [
						E('label', {}, '场景一键模板'),
						E('div', { 'class': 'zb-presets' }, roleTemplates)
					]),
					E('div', { 'class': 'zb-field' }, [
						E('label', {}, '快速限速模板（Mbps）'),
						E('div', { 'class': 'zb-presets' }, speedPresets)
					]),
					E('div', { 'class': 'zb-grid-2' }, [
						E('div', { 'class': 'zb-field' }, [ E('label', {}, '下载限速 (Mbps，0=不限)'), downInp ]),
						E('div', { 'class': 'zb-field' }, [ E('label', {}, '上传限速 (Mbps，0=不限)'), upInp ])
					]),
					E('label', { 'class': 'cbi-checkbox' }, [ blkCb, E('span', {}, '立即手动禁止此设备联网') ]),
					E('div', { 'class': 'zb-subcard' }, [
						E('label', { 'class': 'cbi-checkbox' }, [ schedCb, E('span', {}, '启用分时段断网计划（支持跨午夜与多时段，可点击下方小时格快选主时段）') ]),
						E('div', { 'class': 'zb-grid-2' }, [
							E('div', { 'class': 'zb-field' }, [ E('label', {}, '时段 1 开始断网'), sStart ]),
							E('div', { 'class': 'zb-field' }, [ E('label', {}, '时段 1 恢复联网'), sEnd ])
						]),
						modalGantt,
						E('div', { 'class': 'zb-days' }, dayChips),
						extraSlotsHost,
						E('div', { 'style': 'margin-top:8px' }, [ addSlotBtn ])
					]),
					E('div', { 'class': 'zb-subcard' }, [
						E('div', { 'class': 'zb-grid-2' }, [
							E('div', { 'class': 'zb-field' }, [ E('label', {}, '流量配额上限 (GB，0=不限)'), quotaGbInp ]),
							E('div', { 'class': 'zb-field' }, [ E('label', {}, '统计周期'), periodSel ])
						])
					]),
					msgEl
				]),
				E('div', { 'class': 'right' }, [
					E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, '取消'),
					' ',
					saveBtn
				])
			]);
		}

		var enSwitch = E('input', { 'type': 'checkbox', 'checked': state.global && state.global.enabled ? 'checked' : null });
		enSwitch.addEventListener('change', function() {
			var g = state.global || { lan_dev: 'br-lan', total_dl_mbps: 1000 };
			callSaveGlobal(!!enSwitch.checked, g.lan_dev || 'br-lan', g.total_dl_mbps || 1000).then(function() {
				if (window.zwToast) window.zwToast(enSwitch.checked ? '终端管控引擎已启用' : '终端管控引擎已暂停', 'ok');
				reload();
			});
		});

		var searchInp = E('input', { 'type': 'search', 'class': 'cbi-input-text zb-search', 'placeholder': '搜索设备名 / IP / MAC…' });
		searchInp.addEventListener('input', function() {
			search = (searchInp.value || '').trim().toLowerCase();
			paint();
		});

		var filterBtns = [
			{ id: 'all', lbl: '全部设备' },
			{ id: 'managed', lbl: '已设策略' },
			{ id: 'blocked', lbl: '阻断中' }
		].map(function(f) {
			var b = E('button', {
				'type': 'button',
				'class': 'zb-tab' + (f.id === filter ? ' is-active' : ''),
				'data-f': f.id,
				'click': function() {
					filter = f.id;
					filterBtns.forEach(function(x) { x.classList.toggle('is-active', x.getAttribute('data-f') === filter); });
					paint();
				}
			}, f.lbl);
			return b;
		});

		var header = E('header', { 'class': 'zb-hero' }, [
			E('div', { 'class': 'zb-hero-copy' }, [
				E('h2', {}, '终端限速与行为管控'),
				E('p', {}, '基于原生 nftables + tc HTB：按 MAC 精准限速、跨午夜分时段断网与日月流量配额，零常驻守护。')
			]),
			E('div', { 'class': 'zb-hero-acts' }, [
				E('label', { 'class': 'cbi-checkbox' }, [ enSwitch, E('span', {}, '启用管控引擎') ]),
				E('button', { 'type': 'button', 'class': 'btn', 'click': function() { callResetQuota('all').then(function() { if (window.zwToast) window.zwToast('已清零全部流量配额统计', 'ok'); reload(); }); } }, '重置全部配额'),
				E('button', { 'type': 'button', 'class': 'btn cbi-button-apply', 'click': function() { openEditModal(null); } }, '+ 手动添加 MAC')
			])
		]);

		var toolbar = E('div', { 'class': 'zb-toolbar' }, [
			E('div', { 'class': 'zb-tabs' }, filterBtns),
			searchInp
		]);

		function getRouterClock() {
			var st = state.server_time;
			if (st && isFinite(Number(st.hour)) && isFinite(Number(st.minute))) {
				return {
					hhmm: st.hhmm || (pad2(st.hour) + ':' + pad2(st.minute)),
					hour: Number(st.hour),
					minute: Number(st.minute),
					dow: Number(st.dow || 1)
				};
			}
			var now = new Date();
			var w = now.getDay();
			return {
				hhmm: pad2(now.getHours()) + ':' + pad2(now.getMinutes()),
				hour: now.getHours(),
				minute: now.getMinutes(),
				dow: w === 0 ? 7 : w
			};
		}

		function paintGantt(allDevs) {
			ganttHost.innerHTML = '';
			var clk = getRouterClock();
			var nowPct = (((clk.hour * 60 + clk.minute) / 1440) * 100).toFixed(2);
			var managed = allDevs.filter(function(d) { return d.managed; });
			managed.sort(function(a, b) {
				var aOn = a.sched_enabled ? 1 : 0;
				var bOn = b.sched_enabled ? 1 : 0;
				if (aOn !== bOn) return bOn - aOn;
				return (a.name || '').localeCompare(b.name || '');
			});

			var headActs = [];
			if (managed.length > 8) {
				headActs.push(E('button', {
					'type': 'button',
					'class': 'btn',
					'click': function() { ganttExpanded = !ganttExpanded; paintGantt(allDevs); }
				}, ganttExpanded ? '收起列表' : ('展开全部 (' + managed.length + ')')));
			}

			ganttHost.appendChild(E('div', { 'class': 'zb-gantt-head' }, [
				E('div', { 'class': 'zb-gantt-title-grp' }, [
					E('h4', {}, '24 小时跨午夜断网时段甘特表'),
					E('span', { 'class': 'zb-pill is-ok' }, '路由时钟 ' + clk.hhmm)
				]),
				E('div', { 'class': 'zb-gantt-legend' }, [
					E('span', { 'class': 'zb-g-leg' }, [ E('i', { 'class': 'zb-g-sw is-block' }), '断网时段（点击小时格调整）' ]),
					E('span', { 'class': 'zb-g-leg' }, [ E('i', { 'class': 'zb-g-sw is-allow' }), '放行' ]),
					E('span', { 'class': 'zb-g-leg' }, [ E('i', { 'class': 'zb-g-sw is-now' }), '当前时刻' ])
				].concat(headActs))
			]));

			if (!managed.length) {
				ganttHost.appendChild(E('div', { 'class': 'zb-gantt-empty' }, [
					E('span', {}, '暂无受控终端。为下方任意设备点击「设置管控」后即可在此按小时可视化编排跨午夜断网计划。'),
					E('button', { 'type': 'button', 'class': 'btn', 'click': function() { openEditModal(null); } }, '+ 添加设备定时')
				]));
				return;
			}

			var shown = ganttExpanded ? managed : managed.slice(0, 8);
			var scrollWrap = E('div', { 'class': 'zb-gantt-scroll' });
			var table = E('div', { 'class': 'zb-gantt-table' });

			// Ruler row
			var rulerTrack = E('div', { 'class': 'zb-g-ruler-track' }, [
				E('span', { 'style': 'left:0%' }, '00'),
				E('span', { 'style': 'left:16.67%' }, '04'),
				E('span', { 'style': 'left:33.33%' }, '08'),
				E('span', { 'style': 'left:50%' }, '12'),
				E('span', { 'style': 'left:66.67%' }, '16'),
				E('span', { 'style': 'left:83.33%' }, '20'),
				E('span', { 'style': 'left:100%' }, '24'),
				E('i', { 'class': 'zb-g-now-tag', 'style': 'left:' + nowPct + '%' }, clk.hhmm)
			]);
			table.appendChild(E('div', { 'class': 'zb-g-row is-ruler' }, [
				E('div', { 'class': 'zb-g-dev' }, '终端 / 断网窗口'),
				rulerTrack
			]));

			shown.forEach(function(d) {
				var slots = parseSchedSlots(d.sched_slots, d.sched_start, d.sched_end, d.sched_days);
				var isMulti = slots.length > 1;
				var draft = isMulti ? null : pendingSched[d.mac];
				var curEn = draft ? draft.sched_enabled : !!d.sched_enabled;
				var curS = draft ? draft.sched_start : (d.sched_start || '23:00');
				var curE = draft ? draft.sched_end : (d.sched_end || '07:00');
				var mask = isMulti
					? computeMultiSlotMask(slots, clk.dow, curEn)
					: computeHourMask(curS, curE, curEn);
				var activeToday = isMulti
					? slots.some(function(sl) { return String(sl.days || '').split(',').indexOf(String(clk.dow)) >= 0; })
					: (String(d.sched_days || '1,2,3,4,5,6,7').split(',').indexOf(String(clk.dow)) >= 0);

				var cells = [];
				for (var h = 0; h < 24; h++) {
					(function(hr) {
						var on = mask[hr];
						cells.push(E('button', {
							'type': 'button',
							'class': 'zb-g-cell ' + (on ? 'is-block' : 'is-allow') + (!activeToday && on ? ' is-offday' : ''),
							'data-h': String(hr),
							'aria-pressed': on ? 'true' : 'false',
							'aria-label': (d.name || d.mac) + ' ' + pad2(hr) + ':00–' + pad2((hr + 1) % 24) + ':00 ' + (on ? '断网时段' : '放行'),
							'title': isMulti ? '该设备包含多时段计划，点击打开弹窗编辑' : (pad2(hr) + ':00–' + pad2((hr + 1) % 24) + ':00 · 点击切换'),
							'click': function() {
								if (isMulti) {
									openEditModal(d);
									return;
								}
								var next = toggleScheduleHour(curEn, curS, curE, hr);
								if (next.clamped_24h) {
									if (window.zwToast)
										window.zwToast('分时段计划最多覆盖 23 小时；全天断网请直接使用「一键断网」', 'info');
									return;
								}
								pendingSched[d.mac] = {
									sched_enabled: next.sched_enabled,
									sched_start: next.sched_start,
									sched_end: next.sched_end
								};
								paintGantt(allDevs);
							}
						}, ''));
					})(h);
				}

				var track = E('div', { 'class': 'zb-g-track' }, cells.concat([
					E('i', { 'class': 'zb-g-now-line', 'style': 'left:' + nowPct + '%', 'aria-hidden': 'true' })
				]));

				var devSubParts = [
					E('span', { 'class': 'zb-g-win' }, curEn ? (isMulti ? ('多时段 (' + slots.length + ')') : (curS + '–' + curE)) : '未设定时')
				];
				if (curEn && !activeToday)
					devSubParts.push(E('span', { 'class': 'zb-g-offday' }, '今日未生效'));

				var devCol = E('div', { 'class': 'zb-g-dev' }, [
					E('button', {
						'type': 'button',
						'class': 'zb-g-name-btn',
						'click': function() { openEditModal(d); }
					}, d.name || d.mac),
					E('div', { 'class': 'zb-g-sub' }, devSubParts)
				]);

				var rowKids = [ devCol, track ];
				if (draft) {
					var saveDraftBtn = E('button', {
						'type': 'button',
						'class': 'btn cbi-button-apply zb-g-draft-btn',
						'click': function() {
							saveDraftBtn.disabled = true;
							callSaveDevice(
								d.mac, d.name || '', d.enabled !== false, !!d.blocked,
								Number(d.down_kbps || 0), Number(d.up_kbps || 0),
								!!draft.sched_enabled, draft.sched_start, draft.sched_end,
								d.sched_days || '1,2,3,4,5,6,7', '', Number(d.quota_mb || 0), d.quota_period || 'daily'
							).then(function(res) {
								if (res && res.ok) {
									delete pendingSched[d.mac];
									if (window.zwToast) window.zwToast('已保存 ' + (d.name || d.mac) + ' 的断网时段计划', 'ok');
									reload();
								} else {
									saveDraftBtn.disabled = false;
									if (window.zwToast) window.zwToast('保存失败：' + ((res && res.error) || ''), 'error');
								}
							});
						}
					}, draft.sched_enabled ? ('保存 ' + draft.sched_start + '–' + draft.sched_end) : '保存(关闭定时)');
					var undoBtn = E('button', {
						'type': 'button',
						'class': 'btn zb-g-draft-btn',
						'click': function() { delete pendingSched[d.mac]; paintGantt(allDevs); }
					}, '撤销');
					rowKids.push(E('div', { 'class': 'zb-g-draft-bar' }, [ saveDraftBtn, undoBtn ]));
				}

				table.appendChild(E('div', { 'class': 'zb-g-row' + (draft ? ' is-dirty' : '') }, rowKids));
			});

			scrollWrap.appendChild(table);
			ganttHost.appendChild(scrollWrap);
		}

		function paint() {
			if (state.tc_warning) {
				tcWarnHost.hidden = false;
				tcWarnHost.textContent = '检测到局域网接口存在外部 QoS / SQM 队列（' + state.tc_warning + '），已自动保留原队列未覆盖（阻断、配额与上行限速照常生效；建议将 SQM 挂载在 WAN 口而非 LAN 口）。';
			} else {
				tcWarnHost.hidden = true;
			}
			var devs = (state.devices || []).slice();
			devs.sort(function(a, b) {
				if (a.managed !== b.managed) return a.managed ? -1 : 1;
				if (a.online !== b.online) return a.online ? -1 : 1;
				return (a.name || '').localeCompare(b.name || '');
			});

			var managedCnt = devs.filter(function(d) { return d.managed; }).length;
			var limitedCnt = devs.filter(function(d) { return d.managed && (d.down_kbps > 0 || d.up_kbps > 0); }).length;
			var blockedCnt = devs.filter(function(d) { return d.block_reason && d.block_reason !== 'none'; }).length;
			var quotaCnt = devs.filter(function(d) { return d.managed && d.quota_mb > 0; }).length;

			kpiHost.innerHTML = '';
			[
				{ lbl: '已管控终端', val: managedCnt + ' 台', sub: '共发现 ' + devs.length + ' 台局域网设备' },
				{ lbl: '限速生效中', val: limitedCnt + ' 台', sub: 'tc HTB 下载 + nft 上传' },
				{ lbl: '当前阻断中', val: blockedCnt + ' 台', sub: '含手动 / 定时 / 超额' },
				{ lbl: '流量配额监控', val: quotaCnt + ' 台', sub: '按日 / 月自动清零' }
			].forEach(function(k) {
				kpiHost.appendChild(E('div', { 'class': 'zb-kpi' }, [
					E('span', { 'class': 'zb-kpi-lbl' }, k.lbl),
					E('strong', { 'class': 'zb-kpi-val' }, k.val),
					E('span', { 'class': 'zb-kpi-sub' }, k.sub)
				]));
			});

			paintGantt(devs);

			var visible = devs.filter(function(d) {
				if (filter === 'managed' && !d.managed) return false;
				if (filter === 'blocked' && (!d.block_reason || d.block_reason === 'none')) return false;
				if (search) {
					var hay = ((d.name || '') + ' ' + (d.ip || '') + ' ' + (d.mac || '')).toLowerCase();
					if (hay.indexOf(search) < 0) return false;
				}
				return true;
			});

			listHost.innerHTML = '';
			if (!visible.length) {
				listHost.appendChild(E('div', { 'class': 'zb-empty' }, '当前筛选条件下没有终端设备'));
				return;
			}

			var totalDlKbps = Math.max(10000, Number((state.global && state.global.total_dl_mbps) || 1000) * 1000);

			visible.forEach(function(d) {
				var badge = reasonBadge(d.block_reason);
				var qPct = (d.quota_mb > 0) ? Math.min(100, Math.round(((d.used_bytes || 0) / (d.quota_mb * 1048576)) * 100)) : 0;
				var tags = [];
				if (d.down_kbps > 0 || d.up_kbps > 0)
					tags.push(E('span', { 'class': 'zb-tag' }, '↓ ' + fmtSpeed(d.down_kbps) + ' / ↑ ' + fmtSpeed(d.up_kbps)));
				if (d.sched_enabled)
					tags.push(E('span', { 'class': 'zb-tag' }, '定时断网 ' + d.sched_start + '–' + d.sched_end));
				if (d.quota_mb > 0)
					tags.push(E('span', { 'class': 'zb-tag' }, (d.quota_period === 'monthly' ? '月' : '日') + '配额 ' + fmtBytes(d.used_bytes) + ' / ' + (d.quota_mb / 1024).toFixed(1) + ' GB (' + qPct + '%)'));

				var vizEls = [];
				if (d.down_kbps > 0 || d.up_kbps > 0) {
					var dlPct = d.down_kbps > 0 ? Math.max(4, Math.min(100, Math.round((d.down_kbps / totalDlKbps) * 100))) : 0;
					var upBase = Math.max(10000, Math.round(totalDlKbps * 0.5));
					var ulPct = d.up_kbps > 0 ? Math.max(4, Math.min(100, Math.round((d.up_kbps / upBase) * 100))) : 0;
					var htbRows = [];
					if (d.down_kbps > 0) {
						htbRows.push(E('div', { 'class': 'zb-htb-row' }, [
							E('span', { 'class': 'zb-htb-lbl' }, '↓ ' + fmtSpeed(d.down_kbps)),
							E('div', { 'class': 'zb-htb-bar' }, [ E('i', { 'class': 'is-dl', 'style': 'width:' + dlPct + '%' }) ]),
							E('span', { 'class': 'zb-htb-pct' }, dlPct + '%')
						]));
					}
					if (d.up_kbps > 0) {
						htbRows.push(E('div', { 'class': 'zb-htb-row' }, [
							E('span', { 'class': 'zb-htb-lbl' }, '↑ ' + fmtSpeed(d.up_kbps)),
							E('div', { 'class': 'zb-htb-bar' }, [ E('i', { 'class': 'is-ul', 'style': 'width:' + ulPct + '%' }) ]),
							E('span', { 'class': 'zb-htb-pct' }, ulPct + '%')
						]));
					}
					vizEls.push(E('div', { 'class': 'zb-htb-wrap' }, htbRows));
				}

				var ringEl = '';
				if (d.quota_mb > 0) {
					var ringHost = E('div', { 'class': 'zb-qring-box' });
					ringHost.innerHTML = buildQuotaRingSvg(d.used_bytes, d.quota_mb, d.quota_period);
					ringEl = ringHost;
				}

				var acts = [
					E('button', {
						'type': 'button',
						'class': 'btn',
						'click': function() { openEditModal(d); }
					}, d.managed ? '编辑策略' : '设置管控'),
					E('button', {
						'type': 'button',
						'class': 'btn ' + (d.blocked ? '' : 'cbi-button-negative'),
						'click': function() {
							callToggleBlock(d.mac, !d.blocked, d.name).then(function() {
								if (window.zwToast) window.zwToast(!d.blocked ? '已阻断该终端上网' : '已解除手动阻断', 'ok');
								reload();
							});
						}
					}, d.blocked ? '解除阻断' : '一键断网')
				];
				if (d.managed) {
					acts.push(E('button', {
						'type': 'button',
						'class': 'btn',
						'click': function() {
							callDeleteDevice(d.mac).then(function() {
								delete pendingSched[d.mac];
								if (window.zwToast) window.zwToast('已移除该设备的管控策略', 'ok');
								reload();
							});
						}
					}, '移除'));
				}

				listHost.appendChild(E('article', { 'class': 'zb-card' + (d.managed ? ' is-managed' : '') }, [
					E('div', { 'class': 'zb-card-main' }, [
						E('div', { 'class': 'zb-card-top' }, [
							E('span', { 'class': 'zb-dot ' + (d.online ? 'is-on' : 'is-off') }),
							E('strong', { 'class': 'zb-name' }, d.name || d.mac),
							E('span', { 'class': 'zb-pill ' + badge.cls }, badge.text)
						]),
						E('div', { 'class': 'zb-meta' }, [
							E('span', {}, d.ip || '未分配 IP'),
							E('span', {}, d.mac),
							d.used_bytes > 0 ? E('span', {}, '已统计 ' + fmtBytes(d.used_bytes)) : ''
						]),
						tags.length ? E('div', { 'class': 'zb-tags' }, tags) : '',
						vizEls.length ? E('div', { 'class': 'zb-viz-strip' }, vizEls) : ''
					]),
					E('div', { 'class': 'zb-card-right' }, [
						ringEl,
						E('div', { 'class': 'zb-card-acts' }, acts)
					])
				]));
			});
		}

		root.appendChild(header);
		root.appendChild(tcWarnHost);
		root.appendChild(kpiHost);
		root.appendChild(ganttHost);
		root.appendChild(toolbar);
		root.appendChild(listHost);
		paint();
		return root;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
