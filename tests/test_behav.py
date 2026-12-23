"""Automated regression tests for standalone AA9skillz-BN/luci-app-zwrt-behav."""
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")
MAKE = shutil.which("make")
UCODE = os.environ.get("UCODE_TEST_BIN") or shutil.which("ucode")
UCODE_LIB = os.environ.get("UCODE_LIB_DIR")


class ZwrtBehavTests(unittest.TestCase):
    def test_package_layout_contracts_and_syntax(self):
        makefile = (ROOT / "Makefile").read_text(encoding="utf-8")
        self.assertIn("PKG_NAME:=luci-app-zwrt-behav", makefile)
        self.assertIn("PKG_VERSION:=1.1.0", makefile)
        self.assertIn("PKGARCH:=all", makefile)
        self.assertNotIn("$$f", makefile)

        css = (ROOT / "htdocs/luci-static/resources/view/zwrt-behav/overview.css").read_text(encoding="utf-8")
        clean_css = re.sub(r"/\*[\s\S]*?\*/", "", css)
        self.assertEqual(clean_css.count("{"), clean_css.count("}"))
        self.assertIn(':root[data-theme="dark"] .zb-card', css)
        for tok in (".zb-gantt-panel", ".zb-g-cell.is-block", ".zb-qring", ".zb-htb-bar", "prefers-reduced-motion", 'html[data-aurora-motion="off"]'):
            self.assertIn(tok, css)

        for sh_rel in ("root/usr/sbin/zwrt-behav", "root/etc/init.d/zwrt-behav"):
            res = subprocess.run(["sh", "-n", str(ROOT / sh_rel)], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, f"{sh_rel}: {res.stderr}")

        uc = (ROOT / "root/usr/share/rpcd/ucode/zwrt-behav.uc").read_text(encoding="utf-8")
        self.assertNotIn("(?:", uc)
        self.assertNotIn("/\\x00/", uc)
        self.assertIn("version: '1.1.0'", uc)
        self.assertIn("server_time", uc)

        ov_js = (ROOT / "htdocs/luci-static/resources/view/zwrt-behav/overview.js").read_text(encoding="utf-8")
        for tok in ("?v=1.1.0", "computeHourMask", "toggleScheduleHour", "buildQuotaRingSvg", "zb-gantt-panel"):
            self.assertIn(tok, ov_js)
        # Important #5: paintGantt must sort by persisted sched_enabled (never pendingSched), and clear pendingSched on modal save/delete
        self.assertNotIn("pendingSched[a.mac] ? pendingSched[a.mac].sched_enabled", ov_js)
        self.assertGreaterEqual(ov_js.count("delete pendingSched["), 4, "must clear pendingSched on save, undo, modal save & delete")
        # Important #6: no negative margin on .zb-g-row.is-dirty inside overflow-x scroll container
        self.assertNotRegex(css, r"\.zb-g-row\.is-dirty\s*\{[^}]*margin:\s*-")

        if NODE:
            js_res = subprocess.run(
                [NODE, "--check", str(ROOT / "htdocs/luci-static/resources/view/zwrt-behav/overview.js")],
                capture_output=True,
                text=True,
            )
            self.assertEqual(js_res.returncode, 0, js_res.stderr)

    @unittest.skipUnless(MAKE, "GNU make required")
    def test_makefile_openwrt_install_harness(self):
        with tempfile.TemporaryDirectory() as tmp:
            td = Path(tmp)
            inc = td / "include"
            inc.mkdir()
            stage = td / "stage"
            stage.mkdir()
            (td / "rules.mk").write_text(
                "INSTALL_DIR:=install -d -m 0755\nINSTALL_DATA:=install -m 0644\n"
                "INSTALL_CONF:=install -m 0600\nINSTALL_BIN:=install -m 0755\n",
                encoding="utf-8",
            )
            (inc / "package.mk").write_text(
                "define BuildPackage\ntest-install:\n\t$(call Package/$(1)/install,$(STAGE_DIR))\nendef\n",
                encoding="utf-8",
            )
            res = subprocess.run(
                [MAKE, "-C", str(ROOT), f"TOPDIR={td}", f"INCLUDE_DIR={inc}", f"STAGE_DIR={stage}", "test-install"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
            for rel in (
                "www/luci-static/resources/view/zwrt-behav/overview.js",
                "www/luci-static/resources/view/zwrt-behav/overview.css",
                "usr/share/luci/menu.d/luci-app-zwrt-behav.json",
                "usr/share/rpcd/acl.d/luci-app-zwrt-behav.json",
                "usr/share/rpcd/ucode/zwrt-behav.uc",
                "usr/sbin/zwrt-behav",
                "etc/init.d/zwrt-behav",
                "etc/config/zwrt_behav",
                "lib/upgrade/keep.d/luci-app-zwrt-behav",
            ):
                self.assertTrue((stage / rel).is_file(), rel)

    def test_shell_engine_schedule_rate_limit_quota_and_cron_lifecycle(self):
        with tempfile.TemporaryDirectory() as tmp:
            sr = Path(tmp)
            (sr / "etc/config").mkdir(parents=True)
            (sr / "proc/net").mkdir(parents=True)
            (sr / "tmp").mkdir(parents=True)
            (sr / "proc/net/arp").write_text(
                "IP address HW type Flags HW address Mask Device\n"
                "192.168.10.20 0x1 0x2 aa:bb:cc:dd:ee:01 * br-lan\n"
                "192.168.10.21 0x1 0x2 aa:bb:cc:dd:ee:02 * br-lan\n",
                encoding="utf-8",
            )
            (sr / "etc/config/zwrt_behav").write_text(
                "config global 'main'\n\toption enabled '1'\n\toption lan_dev 'br-lan'\n\toption total_dl_mbps '1000'\n"
                "config device 'd_aabbccddee01'\n\toption mac 'aa:bb:cc:dd:ee:01'\n\toption enabled '1'\n"
                "\toption blocked '0'\n\toption down_kbps '20000'\n\toption up_kbps '8000'\n"
                "\toption sched_enabled '1'\n\toption sched_start '23:00'\n\toption sched_end '07:00'\n\toption sched_days '1,2,3,4,5'\n"
                "\toption quota_mb '100'\n\toption quota_period 'daily'\n"
                "config device 'd_aabbccddee02'\n\toption mac 'aa:bb:cc:dd:ee:02'\n\toption enabled '1'\n"
                "\toption blocked '0'\n\toption down_kbps '0'\n\toption up_kbps '0'\n"
                "\toption quota_mb '10'\n\toption quota_period 'daily'\n",
                encoding="utf-8",
            )
            # Simulate device 2 hitting 12MB (>10MB quota)
            (sr / "tmp/mock-nft-counters").write_text("cnt_aabbccddee01 1048576\ncnt_aabbccddee02 12582912\n", encoding="utf-8")

            env = dict(os.environ, ZWRT_BEHAV_SYSROOT=str(sr))
            script = str(ROOT / "root/usr/sbin/zwrt-behav")

            # Inside cross-midnight window on Monday 01:30 -> dev1 blocked by schedule, dev2 blocked by quota
            res = subprocess.run(["sh", script, "tick", "01:30", "1", "2026-12-22"], env=env, capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
            nft_txt = (sr / "tmp/zwrt-behav.nft").read_text(encoding="utf-8")
            state_txt = (sr / "tmp/zwrt-behav-state").read_text(encoding="utf-8")
            self.assertIn("aa:bb:cc:dd:ee:01\tschedule\t1048576", state_txt)
            self.assertIn("aa:bb:cc:dd:ee:02\tquota\t12582912", state_txt)
            self.assertIn("blocked_macs", nft_txt)

            # Daytime 10:00 -> dev1 allowed with HTB download mark + nft upload limit, dev2 still quota-blocked
            (sr / "tmp/mock-nft-counters").write_text("cnt_aabbccddee01 0\ncnt_aabbccddee02 0\n", encoding="utf-8")
            res2 = subprocess.run(["sh", script, "tick", "10:00", "1", "2026-12-22"], env=env, capture_output=True, text=True)
            self.assertEqual(res2.returncode, 0, res2.stderr + res2.stdout)
            nft2 = (sr / "tmp/zwrt-behav.nft").read_text(encoding="utf-8")
            tc2 = (sr / "tmp/zwrt-behav.tc").read_text(encoding="utf-8")
            self.assertIn("limit rate over 1000 kbytes/second", nft2)
            self.assertIn("20000\taa:bb:cc:dd:ee:01", tc2)

            # sync-cron installs cron because schedule/quota are enabled
            res3 = subprocess.run(["sh", script, "sync-cron"], env=env, capture_output=True, text=True)
            self.assertEqual(res3.returncode, 0, res3.stderr)
            self.assertIn("zwrt-behav tick", (sr / "etc/crontabs/root").read_text(encoding="utf-8"))

            # Reset quota clears dev2 block
            res4 = subprocess.run(["sh", script, "reset-quota", "aa:bb:cc:dd:ee:02"], env=env, capture_output=True, text=True)
            self.assertEqual(res4.returncode, 0, res4.stderr)
            self.assertIn("aa:bb:cc:dd:ee:02\tnone\t0", (sr / "tmp/zwrt-behav-state").read_text(encoding="utf-8"))

    @unittest.skipUnless(UCODE, "ucode runtime required")
    def test_ucode_rpcd_endpoints(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lib = root / "lib"
            lib.mkdir()
            (lib / "uci.uc").write_text(
                """'use strict';
let store = {
	zwrt_behav: { main: { '.type': 'global', enabled: '1', lan_dev: 'br-lan', total_dl_mbps: '1000' } },
	zwrt_dash: { a1: { '.type': 'alias', mac: 'aa:bb:cc:dd:ee:01', name: '主力平板' } }
};
export function cursor() {
	return {
		get: (p, s, o) => (store[p] && store[p][s]) ? store[p][s][o] : null,
		set: (p, s, o, v) => {
			if (!store[p]) store[p] = {};
			if (!store[p][s]) store[p][s] = {};
			if (v == null) store[p][s]['.type'] = o;
			else store[p][s][o] = v;
		},
		delete: (p, s) => { if (store[p]) delete store[p][s]; },
		commit: () => true,
		foreach: (p, t, cb) => {
			if (!store[p]) return;
			for (let k in keys(store[p])) {
				if (store[p][k]['.type'] == t) {
					let cp = { '.name': k };
					for (let fk in keys(store[p][k])) cp[fk] = store[p][k][fk];
					cb(cp);
				}
			}
		}
	};
};
""",
                encoding="utf-8",
            )
            sr = root / "sr"
            (sr / "proc/net").mkdir(parents=True)
            (sr / "tmp").mkdir(parents=True)
            (sr / "proc/net/arp").write_text("IP HW Flags MAC Mask Dev\n192.168.10.50 0x1 0x2 aa:bb:cc:dd:ee:01 * br-lan\n", encoding="utf-8")
            harness = root / "run.uc"
            harness.write_text(
                f"""'use strict';
let fn = loadfile('{ROOT / "root/usr/share/rpcd/ucode/zwrt-behav.uc"}', {{ raw_mode: true }});
let m = fn()['luci.zwrt_behav'];
let o1 = m.overview.call();
let bad = m.save_device.call({{ args: {{ mac: 'bad' }} }});
let s1 = m.save_device.call({{ args: {{ mac: 'aa:bb:cc:dd:ee:01', name: '主力平板', enabled: true, blocked: false, down_kbps: 20000, up_kbps: 5000, sched_enabled: true, sched_start: '23:00', sched_end: '07:00', sched_days: '1,2,3,4,5', quota_mb: 2048, quota_period: 'daily' }} }});
let o2 = m.overview.call();
let b1 = m.toggle_block.call({{ args: {{ mac: 'aa:bb:cc:dd:ee:01', blocked: true }} }});
let d1 = m.delete_device.call({{ args: {{ mac: 'aa:bb:cc:dd:ee:01' }} }});
print(sprintf('%J\\n', {{ o1, bad, s1, o2, b1, d1 }}));
""",
                encoding="utf-8",
            )
            cmd = [UCODE, "-L", str(lib)]
            if UCODE_LIB:
                cmd += ["-L", UCODE_LIB]
            cmd.append(str(harness))
            res = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                env=dict(os.environ, ZWRT_BEHAV_SYSROOT=str(sr), ZWRT_BEHAV_MOCK_TIME="01:30:1"),
            )
            self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
            out = json.loads(res.stdout)
            self.assertEqual(out["o1"]["version"], "1.1.0")
            self.assertEqual(out["o1"]["server_time"], {"hhmm": "01:30", "hour": 1, "minute": 30, "dow": 1})
            self.assertEqual(out["o1"]["devices"][0]["name"], "主力平板")
            self.assertFalse(out["bad"]["ok"])
            self.assertTrue(out["s1"]["ok"])
            self.assertTrue(out["o2"]["devices"][0]["managed"])
            self.assertEqual(out["o2"]["devices"][0]["down_kbps"], 20000)
            self.assertTrue(out["b1"]["blocked"])
            self.assertTrue(out["d1"]["ok"])

    @unittest.skipUnless(NODE, "node runtime required")
    def test_gantt_schedule_and_quota_ring_in_node(self):
        script = f"""
const fs = require('fs');
const assert = require('assert');
const src = fs.readFileSync('{ROOT / "htdocs/luci-static/resources/view/zwrt-behav/overview.js"}', 'utf8');
const view = {{ extend: (o) => o }};
const rpc = {{ declare: () => () => Promise.resolve({{}}) }};
const ui = {{}};
const mod = new Function('view', 'rpc', 'ui', src)(view, rpc, ui);

assert.strictEqual(typeof mod.parseHHMM, 'function');
assert.strictEqual(typeof mod.computeHourMask, 'function');
assert.strictEqual(typeof mod.toggleScheduleHour, 'function');
assert.strictEqual(typeof mod.buildQuotaRingSvg, 'function');

// 1. computeHourMask: daytime, cross-midnight, disabled, empty
const mDay = mod.computeHourMask('09:00', '17:00', true);
assert.strictEqual(mDay.length, 24);
assert.strictEqual(mDay[8], false);
assert.strictEqual(mDay[9], true);
assert.strictEqual(mDay[16], true);
assert.strictEqual(mDay[17], false);

const mCross = mod.computeHourMask('23:00', '07:00', true);
assert.strictEqual(mCross[22], false);
assert.strictEqual(mCross[23], true);
assert.strictEqual(mCross[0], true);
assert.strictEqual(mCross[6], true);
assert.strictEqual(mCross[7], false);

assert.ok(mod.computeHourMask('23:00', '07:00', false).every(x => x === false));
assert.ok(mod.computeHourMask('00:00', '00:00', true).every(x => x === false));

// 2. toggleScheduleHour: enable from off, expand/shrink across midnight, disable last hour
const tNew = mod.toggleScheduleHour(false, '23:00', '07:00', 22);
assert.deepStrictEqual(tNew, {{ sched_enabled: true, sched_start: '22:00', sched_end: '23:00', clamped_24h: false }});

const tExp = mod.toggleScheduleHour(true, '23:00', '07:00', 22);
assert.deepStrictEqual(tExp, {{ sched_enabled: true, sched_start: '22:00', sched_end: '07:00', clamped_24h: false }});

const tShrink = mod.toggleScheduleHour(true, '23:00', '07:00', 6);
assert.deepStrictEqual(tShrink, {{ sched_enabled: true, sched_start: '23:00', sched_end: '06:00', clamped_24h: false }});

const tOff = mod.toggleScheduleHour(true, '22:00', '23:00', 22);
assert.strictEqual(tOff.sched_enabled, false);
assert.strictEqual(tOff.clamped_24h, false);

// Review Focus #2: 24th-hour clamp prevents start == end
const tClamp = mod.toggleScheduleHour(true, '23:00', '22:00', 22);
assert.strictEqual(tClamp.clamped_24h, true);
assert.strictEqual(tClamp.sched_enabled, true);
assert.strictEqual(tClamp.sched_start, '23:00');
assert.strictEqual(tClamp.sched_end, '22:00');

// Middle split & external bridge preserve valid HH:MM != HH:MM
const tMid = mod.toggleScheduleHour(true, '22:00', '06:00', 1);
assert.strictEqual(tMid.sched_enabled, true);
assert.notStrictEqual(tMid.sched_start, tMid.sched_end);
const tExt = mod.toggleScheduleHour(true, '22:00', '02:00', 5);
assert.strictEqual(tExt.sched_enabled, true);
assert.strictEqual(tExt.sched_start, '22:00');
assert.strictEqual(tExt.sched_end, '06:00');

// 3. buildQuotaRingSvg: 0%, 50%, 80%, 100%, zero NaN
const r0 = mod.buildQuotaRingSvg(0, 1024, 'daily');
const r50 = mod.buildQuotaRingSvg(512 * 1048576, 1024, 'daily');
const r80 = mod.buildQuotaRingSvg(820 * 1048576, 1024, 'daily');
const r100 = mod.buildQuotaRingSvg(1500 * 1048576, 1024, 'monthly');
assert.ok(r0.includes('<svg') && r0.includes('0%') && !r0.includes('NaN'));
assert.ok(r50.includes('is-ok') && r50.includes('50%'));
assert.ok(r80.includes('is-warn') && r80.includes('80%'));
assert.ok(r100.includes('is-bad') && r100.includes('100%'));

console.log('BEHAV_VIZ_OK');
"""
        res = subprocess.run([NODE, "-e", script], capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
        self.assertIn("BEHAV_VIZ_OK", res.stdout)


if __name__ == "__main__":
    unittest.main()
