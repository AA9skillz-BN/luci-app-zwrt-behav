'use strict';

import { readfile, popen } from 'fs';
import { cursor } from 'uci';

const SYSROOT = getenv('ZWRT_BEHAV_SYSROOT') || '';

function sp(p) {
	return SYSROOT ? (SYSROOT + p) : p;
}

function normMac(m) {
	if (type(m) != 'string')
		return null;
	let low = lc(trim(m));
	if (!match(low, /^[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]$/))
		return null;
	return low;
}

function secNameForMac(mac) {
	return 'd_' + replace(mac, /:/g, '');
}

function isValidHHMM(s) {
	if (type(s) != 'string' || !match(s, /^[0-9][0-9]:[0-9][0-9]$/))
		return false;
	let p = split(s, ':');
	let h = int(p[0]);
	let m = int(p[1]);
	return h == h && m == m && h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

function isValidDays(s) {
	return type(s) == 'string' && length(s) <= 20 && !!match(s, /^[1-7](,[1-7])*$/);
}

function validateSchedSlots(raw) {
	if (raw == null)
		return { ok: true, normalized: '', first: null };
	let items = [];
	if (type(raw) == 'array') {
		for (let it in raw) {
			if (type(it) != 'object')
				return { ok: false, error: 'invalid_sched_slots' };
			push(items, {
				start: trim('' + (it.start || '')),
				end: trim('' + (it.end || '')),
				days: trim('' + (it.days || '1,2,3,4,5,6,7'))
			});
		}
	} else if (type(raw) == 'string') {
		let s = trim(raw);
		if (!length(s))
			return { ok: true, normalized: '', first: null };
		for (let tok in split(s, ';')) {
			let t = trim(tok);
			if (!length(t)) continue;
			let m = match(t, /^([0-9][0-9]:[0-9][0-9])-([0-9][0-9]:[0-9][0-9])@([1-7](,[1-7])*)$/);
			if (!m)
				return { ok: false, error: 'invalid_sched_slots' };
			push(items, { start: m[1], end: m[2], days: m[3] });
		}
	} else {
		return { ok: false, error: 'invalid_sched_slots' };
	}

	if (length(items) > 4)
		return { ok: false, error: 'too_many_sched_slots' };

	let out = [];
	for (let it in items) {
		if (!isValidHHMM(it.start) || !isValidHHMM(it.end) || it.start == it.end || !isValidDays(it.days))
			return { ok: false, error: 'invalid_sched_slots' };
		push(out, it.start + '-' + it.end + '@' + it.days);
	}
	return {
		ok: true,
		normalized: join(';', out),
		first: length(items) > 0 ? items[0] : null
	};
}

function runBehav(args) {
	if (SYSROOT)
		return 0;
	return system('/usr/sbin/zwrt-behav ' + args + ' >/dev/null 2>&1');
}

function readOnlineClients(c) {
	let map = {};

	let aliasMap = {};
	c.foreach('zwrt_dash', 'alias', function(s) {
		let m = normMac(s.mac);
		if (m && s.name)
			aliasMap[m] = '' + s.name;
	});

	let leases = readfile(sp('/tmp/dhcp.leases'));
	if (leases) {
		for (let line in split(leases, '\n')) {
			let p = split(trim(line), /\s+/);
			if (length(p) >= 4) {
				let m = normMac(p[1]);
				if (m) {
					map[m] = {
						mac: m,
						ip: p[2] || '',
						hostname: (p[3] && p[3] != '*') ? p[3] : '',
						alias: aliasMap[m] || '',
						online: false
					};
				}
			}
		}
	}

	let arp = readfile(sp('/proc/net/arp'));
	if (arp) {
		let lines = split(arp, '\n');
		for (let i = 1; i < length(lines); i++) {
			let p = split(trim(lines[i]), /\s+/);
			if (length(p) >= 4) {
				let m = normMac(p[3]);
				if (m && p[2] != '0x0') {
					if (!map[m])
						map[m] = { mac: m, ip: p[0], hostname: '', alias: aliasMap[m] || '', online: true };
					else {
						map[m].ip = p[0];
						map[m].online = true;
					}
				}
			}
		}
	}
	return map;
}

function readRuntimeState() {
	let state = {};
	let raw = readfile(sp('/tmp/zwrt-behav-state'));
	if (raw) {
		for (let line in split(raw, '\n')) {
			let p = split(trim(line), '\t');
			if (length(p) >= 3) {
				let m = normMac(p[0]);
				if (m) {
					let v6s = [];
					if (length(p) >= 5 && length(p[4]) > 0) {
						for (let a in split(p[4], ',')) {
							let ta = trim(a);
							if (length(ta)) push(v6s, ta);
						}
					}
					state[m] = {
						block_reason: p[1] || 'none',
						used_bytes: int(p[2] || '0'),
						ip: p[3] || '',
						ip6s: v6s
					};
				}
			}
		}
	}
	// Prefer hot RAM counters (/tmp/zwrt-behav-usage.state), fallback to Overlay checkpoint (/etc)
	for (let upath in [ '/tmp/zwrt-behav-usage.state', '/etc/zwrt-behav-usage.state' ]) {
		let usage = readfile(sp(upath));
		if (!usage) continue;
		for (let line in split(usage, '\n')) {
			let p = split(trim(line), '\t');
			if (length(p) >= 3) {
				let m = normMac(p[0]);
				if (m && !state[m]) {
					state[m] = {
						block_reason: 'none',
						used_bytes: int(p[2] || '0'),
						ip: '',
						ip6s: []
					};
				}
			}
		}
	}
	return state;
}

function readServerTime() {
	let mock = getenv('ZWRT_BEHAV_MOCK_TIME');
	if (mock && match(mock, /^[0-9][0-9]:[0-9][0-9]:[1-7]$/)) {
		let p = split(mock, ':');
		let h = int(p[0]);
		let m = int(p[1]);
		let d = int(p[2]);
		if (h >= 0 && h <= 23 && m >= 0 && m <= 59)
			return { hhmm: sprintf('%02d:%02d', h, m), hour: h, minute: m, dow: d };
	}
	let lt = localtime();
	let h = lt ? int(lt.hour || 0) : 0;
	let m = lt ? int(lt.min || 0) : 0;
	let w = lt ? int(lt.wday || 0) : 0;
	let dow = (w == 0) ? 7 : w;
	return { hhmm: sprintf('%02d:%02d', h, m), hour: h, minute: m, dow: dow };
}

const methods = {
	overview: {
		call: function() {
			let c = cursor();
			let global = {
				enabled: (c.get('zwrt_behav', 'main', 'enabled') != '0'),
				lan_dev: '' + (c.get('zwrt_behav', 'main', 'lan_dev') || 'br-lan'),
				total_dl_mbps: int(c.get('zwrt_behav', 'main', 'total_dl_mbps') || '1000')
			};
			let tc_warning = trim(readfile(sp('/tmp/zwrt-behav-tc-warn')) || '');

			let clients = readOnlineClients(c);
			let runtime = readRuntimeState();
			let devices = [];
			let seen = {};

			c.foreach('zwrt_behav', 'device', function(s) {
				let m = normMac(s.mac);
				if (!m) return;
				seen[m] = true;
				let cl = clients[m] || {};
				let rt = runtime[m] || { block_reason: 'none', used_bytes: 0, ip6s: [] };
				push(devices, {
					section: s['.name'],
					mac: m,
					name: '' + (s.name || cl.alias || cl.hostname || m),
					ip: cl.ip || rt.ip || '',
					ip6s: rt.ip6s || [],
					online: !!cl.online,
					managed: true,
					enabled: (s.enabled != '0'),
					blocked: (s.blocked == '1'),
					block_reason: rt.block_reason || (s.blocked == '1' ? 'manual' : 'none'),
					down_kbps: int(s.down_kbps || '0'),
					up_kbps: int(s.up_kbps || '0'),
					sched_enabled: (s.sched_enabled == '1'),
					sched_start: '' + (s.sched_start || '23:00'),
					sched_end: '' + (s.sched_end || '07:00'),
					sched_days: '' + (s.sched_days || '1,2,3,4,5,6,7'),
					sched_slots: '' + (s.sched_slots || ''),
					quota_mb: int(s.quota_mb || '0'),
					quota_period: '' + (s.quota_period || 'daily'),
					used_bytes: rt.used_bytes || 0
				});
			});

			for (let m in keys(clients)) {
				if (seen[m]) continue;
				let cl = clients[m];
				push(devices, {
					section: secNameForMac(m),
					mac: m,
					name: cl.alias || cl.hostname || m,
					ip: cl.ip || '',
					ip6s: [],
					online: !!cl.online,
					managed: false,
					enabled: true,
					blocked: false,
					block_reason: 'none',
					down_kbps: 0,
					up_kbps: 0,
					sched_enabled: false,
					sched_start: '23:00',
					sched_end: '07:00',
					sched_days: '1,2,3,4,5,6,7',
					sched_slots: '',
					quota_mb: 0,
					quota_period: 'daily',
					used_bytes: 0
				});
			}

			return { ok: true, version: '1.2.0', server_time: readServerTime(), tc_warning, global, devices };
		}
	},

	save_global: {
		args: { enabled: true, lan_dev: 'br-lan', total_dl_mbps: 1000 },
		call: function(req) {
			let dev = '' + (req.args.lan_dev || 'br-lan');
			if (!match(dev, /^[A-Za-z0-9._-]+$/))
				return { ok: false, error: 'invalid_lan_dev' };
			let dl = int(req.args.total_dl_mbps || 1000);
			if (dl != dl || dl < 10 || dl > 10000)
				return { ok: false, error: 'invalid_total_dl' };

			let c = cursor();
			c.set('zwrt_behav', 'main', 'global');
			c.set('zwrt_behav', 'main', 'enabled', req.args.enabled ? '1' : '0');
			c.set('zwrt_behav', 'main', 'lan_dev', dev);
			c.set('zwrt_behav', 'main', 'total_dl_mbps', '' + dl);
			c.commit('zwrt_behav');
			runBehav('sync-cron');
			runBehav('apply');
			return { ok: true };
		}
	},

	save_device: {
		args: {
			mac: '',
			name: '',
			enabled: true,
			blocked: false,
			down_kbps: 0,
			up_kbps: 0,
			sched_enabled: false,
			sched_start: '23:00',
			sched_end: '07:00',
			sched_days: '1,2,3,4,5,6,7',
			sched_slots: '',
			quota_mb: 0,
			quota_period: 'daily'
		},
		call: function(req) {
			let mac = normMac(req.args.mac);
			if (!mac) return { ok: false, error: 'invalid_mac' };

			let dn = int(req.args.down_kbps || 0);
			let up = int(req.args.up_kbps || 0);
			let qm = int(req.args.quota_mb || 0);
			if (dn != dn || up != up || qm != qm || dn < 0 || dn > 10000000 || up < 0 || up > 10000000 || qm < 0 || qm > 10000000)
				return { ok: false, error: 'invalid_numeric_range' };

			let ss = '' + (req.args.sched_start || '23:00');
			let se = '' + (req.args.sched_end || '07:00');
			let sd = '' + (req.args.sched_days || '1,2,3,4,5,6,7');
			let qp = '' + (req.args.quota_period || 'daily');
			if (!isValidHHMM(ss) || !isValidHHMM(se))
				return { ok: false, error: 'invalid_schedule_time' };
			if (!isValidDays(sd))
				return { ok: false, error: 'invalid_schedule_days' };
			if (qp != 'daily' && qp != 'monthly')
				return { ok: false, error: 'invalid_quota_period' };

			let slotsCheck = validateSchedSlots(req.args.sched_slots);
			if (!slotsCheck.ok)
				return { ok: false, error: slotsCheck.error };
			if (slotsCheck.first) {
				ss = slotsCheck.first.start;
				se = slotsCheck.first.end;
				sd = slotsCheck.first.days;
			}

			let sec = secNameForMac(mac);
			let c = cursor();
			c.set('zwrt_behav', sec, 'device');
			c.set('zwrt_behav', sec, 'mac', mac);
			c.set('zwrt_behav', sec, 'name', substr(trim('' + (req.args.name || '')), 0, 48));
			c.set('zwrt_behav', sec, 'enabled', req.args.enabled === false ? '0' : '1');
			c.set('zwrt_behav', sec, 'blocked', req.args.blocked ? '1' : '0');
			c.set('zwrt_behav', sec, 'down_kbps', '' + dn);
			c.set('zwrt_behav', sec, 'up_kbps', '' + up);
			c.set('zwrt_behav', sec, 'sched_enabled', req.args.sched_enabled ? '1' : '0');
			c.set('zwrt_behav', sec, 'sched_start', ss);
			c.set('zwrt_behav', sec, 'sched_end', se);
			c.set('zwrt_behav', sec, 'sched_days', sd);
			c.set('zwrt_behav', sec, 'sched_slots', slotsCheck.normalized);
			c.set('zwrt_behav', sec, 'quota_mb', '' + qm);
			c.set('zwrt_behav', sec, 'quota_period', qp);
			c.commit('zwrt_behav');
			runBehav('sync-cron');
			runBehav('apply');
			return { ok: true, mac, section: sec };
		}
	},

	toggle_block: {
		args: { mac: '', blocked: false, name: '' },
		call: function(req) {
			let mac = normMac(req.args.mac);
			if (!mac) return { ok: false, error: 'invalid_mac' };
			let sec = secNameForMac(mac);
			let c = cursor();
			if (!c.get('zwrt_behav', sec, 'mac')) {
				c.set('zwrt_behav', sec, 'device');
				c.set('zwrt_behav', sec, 'mac', mac);
				c.set('zwrt_behav', sec, 'name', substr(trim('' + (req.args.name || '')), 0, 48));
				c.set('zwrt_behav', sec, 'enabled', '1');
			}
			c.set('zwrt_behav', sec, 'blocked', req.args.blocked ? '1' : '0');
			c.commit('zwrt_behav');
			runBehav('apply');
			return { ok: true, mac, blocked: !!req.args.blocked };
		}
	},

	delete_device: {
		args: { mac: '' },
		call: function(req) {
			let mac = normMac(req.args.mac);
			if (!mac) return { ok: false, error: 'invalid_mac' };
			let c = cursor();
			c.delete('zwrt_behav', secNameForMac(mac));
			c.commit('zwrt_behav');
			runBehav('sync-cron');
			runBehav('apply');
			return { ok: true, mac };
		}
	},

	reset_quota: {
		args: { mac: 'all' },
		call: function(req) {
			let target = '' + (req.args.mac || 'all');
			if (target != 'all') {
				let m = normMac(target);
				if (!m) return { ok: false, error: 'invalid_mac' };
				target = m;
			}
			runBehav('reset-quota ' + target);
			return { ok: true, target };
		}
	}
};

return { 'luci.zwrt_behav': methods };
