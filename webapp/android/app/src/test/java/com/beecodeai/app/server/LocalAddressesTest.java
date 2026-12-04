package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.net.InetAddress;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

import org.junit.Test;

/**
 * 地址分类 / 去重 / 排序的单测。
 *
 * 被测的是 {@link LocalAddresses#from(List, int)}：分类判据是网络类型而不是地址段
 * （蜂窝 10.x 要排除、Tailscale 100.64 要保留），这类规则最容易在改动里被改坏，
 * 用这里锁住；枚举部分（ConnectivityManager）在真机上验。
 */
public class LocalAddressesTest {
    private static InetAddress ip(String host) throws Exception {
        return InetAddress.getByName(host);
    }

    private static LocalAddresses.Candidate candidate(String interfaceName, String... hosts)
            throws Exception {
        LocalAddresses.Candidate candidate = new LocalAddresses.Candidate(interfaceName);
        for (String host : hosts) candidate.addresses.add(ip(host));
        return candidate;
    }

    private static LocalAddresses.Candidate wifi(String interfaceName, String... hosts)
            throws Exception {
        LocalAddresses.Candidate candidate = candidate(interfaceName, hosts);
        candidate.wifi = true;
        return candidate;
    }

    private static LocalAddresses.Candidate cellular(String interfaceName, String... hosts)
            throws Exception {
        LocalAddresses.Candidate candidate = candidate(interfaceName, hosts);
        candidate.cellular = true;
        return candidate;
    }

    private static LocalAddresses.Candidate vpn(String interfaceName, String... hosts)
            throws Exception {
        LocalAddresses.Candidate candidate = candidate(interfaceName, hosts);
        candidate.vpn = true;
        return candidate;
    }

    private static LocalAddresses.Candidate fallback(
            String interfaceName, String type, String... hosts) throws Exception {
        LocalAddresses.Candidate candidate = candidate(interfaceName, hosts);
        candidate.fallbackType = type;
        return candidate;
    }

    private static LocalAddresses.Candidate hotspot(String interfaceName, String... hosts)
            throws Exception {
        return fallback(interfaceName, LocalAddresses.HOTSPOT, hosts);
    }

    private static List<String> urls(List<LocalAddresses.Address> addresses) {
        List<String> urls = new ArrayList<>();
        for (LocalAddresses.Address address : addresses) urls.add(address.url);
        return urls;
    }

    private static List<String> types(List<LocalAddresses.Address> addresses) {
        List<String> types = new ArrayList<>();
        for (LocalAddresses.Address address : addresses) types.add(address.type);
        return types;
    }

    @Test
    public void wifiIsListedAsWifi() throws Exception {
        List<LocalAddresses.Address> addresses =
                LocalAddresses.from(Arrays.asList(wifi("wlan0", "192.168.0.20")), 9630);
        assertEquals(Arrays.asList("http://192.168.0.20:9630"), urls(addresses));
        assertEquals(Arrays.asList(LocalAddresses.WIFI), types(addresses));
    }

    @Test
    public void cellularOnlyIsExcluded() throws Exception {
        // 蜂窝的 10.x 也是私网段，但其他设备连不上，不能当可连地址。
        List<LocalAddresses.Address> addresses =
                LocalAddresses.from(Arrays.asList(cellular("rmnet0", "10.1.2.3")), 9630);
        assertTrue(addresses.isEmpty());
    }

    @Test
    public void networkWithWifiAndCellularTransportIsKept() throws Exception {
        LocalAddresses.Candidate candidate = candidate("wlan0", "192.168.0.20");
        candidate.cellular = true;
        candidate.wifi = true;
        assertEquals(Arrays.asList(LocalAddresses.WIFI), types(LocalAddresses.from(Arrays.asList(candidate), 9630)));
    }

    @Test
    public void tailscaleAddressIsKeptAsVpn() throws Exception {
        // 100.64/10 不是 site-local，但私有网络（Tailscale）里真能被连。
        List<LocalAddresses.Address> addresses =
                LocalAddresses.from(Arrays.asList(vpn("tun0", "100.64.1.2")), 9630);
        assertEquals(Arrays.asList("http://100.64.1.2:9630"), urls(addresses));
        assertEquals(Arrays.asList(LocalAddresses.VPN), types(addresses));
    }

    @Test
    public void usbIsListedAsUsb() throws Exception {
        LocalAddresses.Candidate candidate = candidate("usb0", "192.168.42.129");
        candidate.usb = true;
        assertEquals(Arrays.asList(LocalAddresses.USB), types(LocalAddresses.from(Arrays.asList(candidate), 9630)));
    }

    @Test
    public void hotspotInterfaceIsListedAsHotspot() throws Exception {
        // 热点不在 getAllNetworks 里，只能按接口名兜底。
        List<LocalAddresses.Address> addresses =
                LocalAddresses.from(Arrays.asList(hotspot("ap0", "192.168.43.1")), 9630);
        assertEquals(Arrays.asList(LocalAddresses.HOTSPOT), types(addresses));
    }

    @Test
    public void usbTetheringInterfaceIsListedAsUsb() throws Exception {
        // USB 网络共享的 rndis0 也不在 getAllNetworks 里，按接口名兜底成 USB。
        List<LocalAddresses.Address> addresses =
                LocalAddresses.from(Arrays.asList(fallback("rndis0", LocalAddresses.USB, "192.168.42.129")), 9630);
        assertEquals(Arrays.asList("http://192.168.42.129:9630"), urls(addresses));
        assertEquals(Arrays.asList(LocalAddresses.USB), types(addresses));
    }

    @Test
    public void wifiTransportOnHotspotInterfaceIsHotspot() throws Exception {
        LocalAddresses.Candidate candidate = wifi("swlan0", "192.168.43.1");
        assertEquals(Arrays.asList(LocalAddresses.HOTSPOT), types(LocalAddresses.from(Arrays.asList(candidate), 9630)));
    }

    @Test
    public void ethernetIsListedAsEthernet() throws Exception {
        LocalAddresses.Candidate candidate = candidate("eth0", "192.168.1.20");
        candidate.ethernet = true;
        assertEquals(Arrays.asList(LocalAddresses.ETHERNET), types(LocalAddresses.from(Arrays.asList(candidate), 9630)));
    }

    @Test
    public void unknownTransportIsListedAsUnknown() throws Exception {
        List<LocalAddresses.Address> addresses =
                LocalAddresses.from(Arrays.asList(candidate("dummy0", "10.0.0.9")), 9630);
        assertEquals(Arrays.asList(LocalAddresses.UNKNOWN), types(addresses));
    }

    @Test
    public void unusableAddressesAreSkipped() throws Exception {
        // 回环、链路本地、IPv6 都不是其他设备能连的地址。
        List<LocalAddresses.Address> addresses = LocalAddresses.from(
                Arrays.asList(wifi("wlan0", "127.0.0.1", "169.254.1.1", "::1", "fe80::1", "192.168.0.20")), 9630);
        assertEquals(Arrays.asList("http://192.168.0.20:9630"), urls(addresses));
    }

    @Test
    public void sameHostKeepsFirstType() throws Exception {
        LocalAddresses.Candidate first = wifi("wlan0", "192.168.0.20");
        LocalAddresses.Candidate second = hotspot("ap0", "192.168.0.20");
        List<LocalAddresses.Address> addresses =
                LocalAddresses.from(Arrays.asList(first, second), 9630);
        assertEquals(1, addresses.size());
        assertEquals(LocalAddresses.WIFI, addresses.get(0).type);
    }

    @Test
    public void orderIsEthernetWifiUsbHotspotVpnUnknown() throws Exception {
        LocalAddresses.Candidate unknown = candidate("dummy0", "10.0.0.9");
        LocalAddresses.Candidate usb = candidate("usb0", "192.168.42.129");
        usb.usb = true;
        LocalAddresses.Candidate ethernet = candidate("eth0", "192.168.1.20");
        ethernet.ethernet = true;
        List<LocalAddresses.Address> addresses = LocalAddresses.from(Arrays.asList(
                unknown,
                vpn("tun0", "100.64.1.2"),
                hotspot("ap0", "192.168.43.1"),
                usb,
                wifi("wlan0", "192.168.0.20"),
                ethernet), 9630);
        assertEquals(
                Arrays.asList(
                        LocalAddresses.ETHERNET,
                        LocalAddresses.WIFI,
                        LocalAddresses.USB,
                        LocalAddresses.HOTSPOT,
                        LocalAddresses.VPN,
                        LocalAddresses.UNKNOWN),
                types(addresses));
    }
}
