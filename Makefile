# SPDX-License-Identifier: MIT
# luci-app-zwrt-behav —— ZWRT 终端行为管控、单设备限速与流量配额中心
#
# 纯上游 nftables + tc (htb/fq_codel) + ucode 实现，零内核补丁、零旧版 iptables、
# 零常驻重型守护进程；仅在启用定时断网或配额时按需注册 cron。

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-zwrt-behav
PKG_VERSION:=1.0.0
PKG_RELEASE:=1

PKG_LICENSE:=MIT
PKG_LICENSE_FILES:=LICENSE
PKG_MAINTAINER:=AA9skillz-BN

include $(INCLUDE_DIR)/package.mk

define Package/$(PKG_NAME)
  SECTION:=luci
  CATEGORY:=LuCI
  SUBMENU:=3. Applications
  TITLE:=ZWRT 终端限速、分时段断网与流量配额
  DEPENDS:=+luci-base +rpcd-mod-ucode +nftables-json +tc-tiny +kmod-sched-core
  PKGARCH:=all
endef

define Package/$(PKG_NAME)/description
  ZWRT 全架构轻量终端行为管控中心：基于原生 nftables 与 tc HTB 实现单设备上下行限速、
  跨午夜分时段断网计划、日/月流量配额统计与超额自动阻断，零内核入侵、零常驻守护。
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
endef

define Build/Compile
endef

define Package/$(PKG_NAME)/conffiles
/etc/config/zwrt_behav
endef

define Package/$(PKG_NAME)/install
	$(INSTALL_DIR) $(1)/www/luci-static/resources/view/zwrt-behav
	$(INSTALL_DATA) ./htdocs/luci-static/resources/view/zwrt-behav/overview.js \
		$(1)/www/luci-static/resources/view/zwrt-behav/overview.js
	$(INSTALL_DATA) ./htdocs/luci-static/resources/view/zwrt-behav/overview.css \
		$(1)/www/luci-static/resources/view/zwrt-behav/overview.css

	$(INSTALL_DIR) $(1)/usr/share/luci/menu.d
	$(INSTALL_DATA) ./root/usr/share/luci/menu.d/luci-app-zwrt-behav.json \
		$(1)/usr/share/luci/menu.d/luci-app-zwrt-behav.json

	$(INSTALL_DIR) $(1)/usr/share/rpcd/acl.d
	$(INSTALL_DATA) ./root/usr/share/rpcd/acl.d/luci-app-zwrt-behav.json \
		$(1)/usr/share/rpcd/acl.d/luci-app-zwrt-behav.json

	$(INSTALL_DIR) $(1)/usr/share/rpcd/ucode
	$(INSTALL_DATA) ./root/usr/share/rpcd/ucode/zwrt-behav.uc \
		$(1)/usr/share/rpcd/ucode/zwrt-behav.uc

	$(INSTALL_DIR) $(1)/usr/sbin
	$(INSTALL_BIN) ./root/usr/sbin/zwrt-behav \
		$(1)/usr/sbin/zwrt-behav

	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_BIN) ./root/etc/init.d/zwrt-behav \
		$(1)/etc/init.d/zwrt-behav

	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) ./root/etc/config/zwrt_behav \
		$(1)/etc/config/zwrt_behav

	$(INSTALL_DIR) $(1)/lib/upgrade/keep.d
	$(INSTALL_DATA) ./root/lib/upgrade/keep.d/luci-app-zwrt-behav \
		$(1)/lib/upgrade/keep.d/luci-app-zwrt-behav
endef

define Package/$(PKG_NAME)/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] && exit 0
/etc/init.d/zwrt-behav enable >/dev/null 2>&1 || true
rm -f /tmp/luci-indexcache* 2>/dev/null
rm -rf /tmp/luci-modulecache/* 2>/dev/null
/etc/init.d/rpcd reload >/dev/null 2>&1 || true
exit 0
endef

define Package/$(PKG_NAME)/prerm
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] && exit 0
/usr/sbin/zwrt-behav stop >/dev/null 2>&1 || true
/etc/init.d/zwrt-behav disable >/dev/null 2>&1 || true
exit 0
endef

$(eval $(call BuildPackage,$(PKG_NAME)))
