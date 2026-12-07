package com.beecodeai.app.server;

import java.util.Set;

/**
 * 只接受本机地址的 mDNS 服务。
 *
 * <p>同一 Wi-Fi 下可能有别的手机也开了无线调试，mDNS 会把它们的端口一起报上来；
 * App 强制连 127.0.0.1，所以必须先把「别人的地址」过滤掉，否则会去敲别人的门。
 * 纯 Java，方便单测。
 */
final class AdbAddressFilter {
    private AdbAddressFilter() {
    }

    /** 去掉 IPv6 的 scope 后缀（fe80::1%wlan0）和方括号。 */
    static String normalize(String address) {
        if (address == null) return "";
        String value = address.trim();
        if (value.startsWith("[") && value.endsWith("]")) {
            value = value.substring(1, value.length() - 1);
        }
        int scope = value.indexOf('%');
        if (scope >= 0) value = value.substring(0, scope);
        return value.toLowerCase(java.util.Locale.US);
    }

    /** 本机地址集合为空时返回 false（调用方走兜底）；否则只认集合内的地址。 */
    static boolean isSelf(String host, Set<String> localAddresses) {
        String normalized = normalize(host);
        if (normalized.isEmpty()) return false;
        for (String address : localAddresses) {
            if (normalized.equals(normalize(address))) return true;
        }
        return false;
    }
}
