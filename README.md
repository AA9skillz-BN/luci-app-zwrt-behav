# luci-app-zwrt-behav

ZWRT 极轻终端限速与行为管控中心（纯上游 `nftables + tc HTB + ucode`，零 `kmod-oaf`、零旧 `iptables`、零常驻重型守护）。

## 核心功能
- **单设备上下行精准限速**：下载走 `br-lan` 出口 `tc htb + fq_codel + cls_fw`（多出口 WAN/5G/USB 统一生效），上传走 `nftables` `limit rate` 精准限流。
- **跨午夜分时段断网计划**：按 MAC 与星期几精确生效，支持 `23:00–07:00` 跨日窗口。
- **日/月流量配额统计与超额阻断**：基于 `nft` 命名计数器累积字节并持久化，跨日/跨月自动清零。
- **按需 cron 零空转**：未配置定时或配额时不注册任何 cron 任务。
