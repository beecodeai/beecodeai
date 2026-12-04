package com.beecodeai.app.server;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 本机可被其他设备访问的 IPv4 地址。
 *
 * 判据是「网络类型」而不是地址段：蜂窝的 10.x 也是私网段，但其他设备连不上；
 * Tailscale 的 100.64/10 不是 site-local，却是真能被连的。所以按 transport 分类，
 * 只排除蜂窝，其余全部列出，让用户按另一台设备所在网络选。
 *
 * 控制面（LocalRuntimePlugin）和注入给 Server 的 PUBLIC_URL 共用这一份实现，
 * 避免两处各选一个地址、选出不一样的结果。
 */
public final class LocalAddresses {
    public static final String WIFI = "wifi";
    public static final String ETHERNET = "ethernet";
    public static final String USB = "usb";
    public static final String HOTSPOT = "hotspot";
    public static final String VPN = "vpn";
    public static final String UNKNOWN = "unknown";

    /** 顺序即界面顺序：有线 → Wi-Fi → USB → 热点 → 私有网络 → 其他。 */
    private static final List<String> ORDER =
            Arrays.asList(ETHERNET, WIFI, USB, HOTSPOT, VPN, UNKNOWN);

    private LocalAddresses() {}

    public static final class Address {
        public final String url;
        public final String type;

        Address(String host, int port, String type) {
            this.url = "http://" + host + ":" + port;
            this.type = type;
        }
    }

    /**
     * 一个候选网络：分类要用的 transport 标记 + 它自己的地址。
     *
     * 单独抽成值对象，是为了让「分类 / 去重 / 排序」脱离 Android framework 单测
     * （见 src/test/.../LocalAddressesTest）。枚举部分仍留在 {@link #list(Context)}。
     */
    static final class Candidate {
        final String interfaceName;
        final List<InetAddress> addresses = new ArrayList<>();
        boolean cellular;
        boolean wifi;
        boolean ethernet;
        boolean usb;
        boolean vpn;
        /**
         * 不在 ConnectivityManager 里的接口按名字归类：热点 ap* / swlan*、USB 网络共享 rndis* / usb*。
         * null 表示来自 ConnectivityManager，用 transport 标记分类。
         */
        String fallbackType;

        Candidate(String interfaceName) {
            this.interfaceName = interfaceName;
        }
    }

    /** 所有可连地址；取不到返回空列表（界面显示「仅本机」）。 */
    public static List<Address> list(Context context, int port) {
        List<Candidate> candidates = new ArrayList<>();
        Set<String> coveredInterfaces = new HashSet<>();
        ConnectivityManager manager =
                (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (manager != null) {
            for (Network network : manager.getAllNetworks()) {
                NetworkCapabilities caps = manager.getNetworkCapabilities(network);
                LinkProperties properties = manager.getLinkProperties(network);
                if (caps == null || properties == null) continue;
                String interfaceName = properties.getInterfaceName();
                Candidate candidate = new Candidate(interfaceName);
                candidate.cellular = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR);
                candidate.wifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI);
                candidate.ethernet = caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET);
                candidate.usb = caps.hasTransport(NetworkCapabilities.TRANSPORT_USB);
                candidate.vpn = caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN);
                for (LinkAddress link : properties.getLinkAddresses()) {
                    candidate.addresses.add(link.getAddress());
                }
                if (interfaceName != null) coveredInterfaces.add(interfaceName);
                candidates.add(candidate);
            }
        }
        // 热点（Wi-Fi AP）和 USB 网络共享不在 getAllNetworks 里，只能按接口名兜底：只认 ap / swlan / rndis / usb，
        // wlan / eth / tun / ppp 分别是 Wi-Fi / 有线 / VPN，不能当成这两类。
        try {
            for (NetworkInterface network : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                String name = network.getName();
                if (network.isLoopback() || !network.isUp() || coveredInterfaces.contains(name)) continue;
                String fallbackType = fallbackType(name);
                if (fallbackType == null) continue;
                Candidate candidate = new Candidate(name);
                candidate.fallbackType = fallbackType;
                for (InetAddress inet : Collections.list(network.getInetAddresses())) {
                    candidate.addresses.add(inet);
                }
                candidates.add(candidate);
            }
        } catch (Exception ignored) {
        }
        return from(candidates, port);
    }

    /** 首选地址（有线优先）；没有返回 null。 */
    public static String primary(Context context, int port) {
        List<Address> all = list(context, port);
        return all.isEmpty() ? null : all.get(0).url;
    }

    /** 分类、去重（同一地址只留第一次出现的类型）、排序。纯逻辑，单测入口。 */
    static List<Address> from(List<Candidate> candidates, int port) {
        Map<String, String> byHost = new LinkedHashMap<>();
        for (Candidate candidate : candidates) {
            if (candidate.fallbackType == null && isCellularOnly(candidate)) continue;
            String type = candidate.fallbackType == null ? classify(candidate) : candidate.fallbackType;
            for (InetAddress inet : candidate.addresses) {
                String host = hostOf(inet);
                if (host != null) byHost.putIfAbsent(host, type);
            }
        }
        List<Address> result = new ArrayList<>();
        for (Map.Entry<String, String> entry : byHost.entrySet()) {
            result.add(new Address(entry.getKey(), port, entry.getValue()));
        }
        result.sort(Comparator.comparingInt(address -> {
            int index = ORDER.indexOf(address.type);
            return index < 0 ? ORDER.size() : index;
        }));
        return result;
    }

    private static boolean isCellularOnly(Candidate candidate) {
        if (!candidate.cellular) return false;
        return !candidate.wifi && !candidate.ethernet && !candidate.vpn && !candidate.usb;
    }

    private static String classify(Candidate candidate) {
        if (candidate.vpn) return VPN;
        if (candidate.wifi) return isHotspotInterface(candidate.interfaceName) ? HOTSPOT : WIFI;
        if (candidate.ethernet) {
            return isHotspotInterface(candidate.interfaceName) ? HOTSPOT : ETHERNET;
        }
        if (candidate.usb) return USB;
        return UNKNOWN;
    }

    private static boolean isHotspotInterface(String interfaceName) {
        return interfaceName != null
                && (interfaceName.startsWith("ap") || interfaceName.startsWith("swlan"));
    }

    private static boolean isUsbInterface(String interfaceName) {
        return interfaceName != null
                && (interfaceName.startsWith("rndis") || interfaceName.startsWith("usb"));
    }

    /** 接口名兜底的归类；不是这两类返回 null。 */
    private static String fallbackType(String interfaceName) {
        if (isHotspotInterface(interfaceName)) return HOTSPOT;
        if (isUsbInterface(interfaceName)) return USB;
        return null;
    }

    /** 只要可路由的 IPv4：跳过回环、链路本地（169.254）。 */
    private static String hostOf(InetAddress inet) {
        if (!(inet instanceof Inet4Address)) return null;
        if (inet.isLoopbackAddress() || inet.isLinkLocalAddress()) return null;
        return inet.getHostAddress();
    }
}
