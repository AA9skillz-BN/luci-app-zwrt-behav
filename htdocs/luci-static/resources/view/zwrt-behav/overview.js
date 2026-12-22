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
	params: [ 'mac', 'name', 'enabled', 'blocked', 'down_kbps', 'up_kbps', 'sched_enabled', 'sched_start', 'sched_end', 'sched_days', 'quota_mb', 'quota_period' ],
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

return view.extend({
	load: function() {
		return callOverview().catch(function() { return { ok: false, global: {}, devices: [] }; });
	},

	render: function(initial) {
		if (!document.getElementById('zwrt-behav-css')) {
			var link = document.createElement('link');
			link.id = 'zwrt-behav-css';
			link.rel = 'stylesheet';
			link.href = L.resource('view/zwrt-behav/overview.css') + '?v=1.0.0';
			document.head.appendChild(link);
		}

		var state = initial || { global: { enabled: true, lan_dev: 'br-lan', total_dl_mbps: 1000 }, devices: [] };
		var filter = 'all';
		var search = '';

		var root = E('div', { 'class': 'zb-page' });
		var kpiHost = E('section', { 'class': 'zb-kpis' });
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
				sched_enabled: false, sched_start: '23:00', sched_end: '07:00', sched_days: '1,2,3,4,5,6,7',
				quota_mb: 0, quota_period: 'daily'
			};

			var macInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': dev.mac, 'placeholder': 'aa:bb:cc:dd:ee:ff', 'disabled': dev.mac ? 'disabled' : null });
			var nameInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': dev.name || '', 'placeholder': '设备备注名称' });
			var downInp = E('input', { 'type': 'number', 'class': 'cbi-input-text', 'min': '0', 'max': '10000', 'step': '1', 'value': String(Math.round((dev.down_kbps || 0) / 1000)) });
			var upInp = E('input', { 'type': 'number', 'class': 'cbi-input-text', 'min': '0', 'max': '10000', 'step': '1', 'value': String(Math.round((dev.up_kbps || 0) / 1000)) });
			var blkCb = E('input', { 'type': 'checkbox', 'checked': dev.blocked ? 'checked' : null });
			var schedCb = E('input', { 'type': 'checkbox', 'checked': dev.sched_enabled ? 'checked' : null });
			var sStart = E('input', { 'type': 'time', 'class': 'cbi-input-text', 'value': dev.sched_start || '23:00' });
			var sEnd = E('input', { 'type': 'time', 'class': 'cbi-input-text', 'value': dev.sched_end || '07:00' });
			var selectedDays = {};
			String(dev.sched_days || '1,2,3,4,5,6,7').split(',').forEach(function(d) { if (d) selectedDays[d] = true; });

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

			var quotaGbInp = E('input', { 'type': 'number', 'class': 'cbi-input-text', 'min': '0', 'max': '10000', 'step': '0.5', 'value': String(dev.quota_mb ? +(dev.quota_mb / 1024).toFixed(2) : 0) });
			var periodSel = E('select', { 'class': 'cbi-input-select' }, [
				E('option', { 'value': 'daily', 'selected': dev.quota_period !== 'monthly' ? 'selected' : null }, '每日自动重置'),
				E('option', { 'value': 'monthly', 'selected': dev.quota_period === 'monthly' ? 'selected' : null }, '每月自动重置')
			]);
			var msgEl = E('div', { 'class': 'zb-msg' }, '');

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
						(sStart.value || '23:00').slice(0, 5),
						(sEnd.value || '07:00').slice(0, 5),
						daysArr.join(','),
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
						E('label', {}, '快速限速模板（Mbps）'),
						E('div', { 'class': 'zb-presets' }, speedPresets)
					]),
					E('div', { 'class': 'zb-grid-2' }, [
						E('div', { 'class': 'zb-field' }, [ E('label', {}, '下载限速 (Mbps，0=不限)'), downInp ]),
						E('div', { 'class': 'zb-field' }, [ E('label', {}, '上传限速 (Mbps，0=不限)'), upInp ])
					]),
					E('label', { 'class': 'cbi-checkbox' }, [ blkCb, E('span', {}, '立即手动禁止此设备联网') ]),
					E('div', { 'class': 'zb-subcard' }, [
						E('label', { 'class': 'cbi-checkbox' }, [ schedCb, E('span', {}, '启用分时段断网计划（支持跨午夜）') ]),
						E('div', { 'class': 'zb-grid-2' }, [
							E('div', { 'class': 'zb-field' }, [ E('label', {}, '开始断网'), sStart ]),
							E('div', { 'class': 'zb-field' }, [ E('label', {}, '恢复联网'), sEnd ])
						]),
						E('div', { 'class': 'zb-days' }, dayChips)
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

		function paint() {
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
						d.quota_mb > 0 ? E('div', { 'class': 'zb-qbar' }, [ E('i', { 'style': 'width:' + qPct + '%', 'class': qPct >= 90 ? 'is-bad' : '' }) ]) : ''
					]),
					E('div', { 'class': 'zb-card-acts' }, acts)
				]));
			});
		}

		root.appendChild(header);
		root.appendChild(kpiHost);
		root.appendChild(toolbar);
		root.appendChild(listHost);
		paint();
		return root;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
