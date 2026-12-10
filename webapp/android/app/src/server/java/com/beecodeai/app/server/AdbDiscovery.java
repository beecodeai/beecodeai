package com.beecodeai.app.server;

import android.net.nsd.NsdManager;
import android.os.Build;
import android.net.nsd.NsdServiceInfo;
import android.util.Log;

import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.Set;

/**
 * 无线调试的 mDNS/NSD 发现：起停发现、过滤本机服务、上报端口。
 *
 * <p>监听器与地址缓存仍挂在 AdbController 上（volatile）：回调会在主线程与 worker 之间交叉，
 * 过期回调的判据不变。
 */
final class AdbDiscovery {
    private final AdbController owner;

    AdbDiscovery(AdbController owner) {
        this.owner = owner;
    }

    /** 停看护时把 NSD 监听一并停掉，否则下次 startDiscovery 看到非空监听会直接跳过，服务重启后永远收不到新端口。 */
    void stopDiscovery() {
        if (owner.nsdManager == null) {
            owner.pairingListener = null;
            owner.connectListener = null;
            return;
        }
        NsdManager.DiscoveryListener pairing = owner.pairingListener;
        owner.pairingListener = null;
        if (pairing != null) {
            try {
                owner.nsdManager.stopServiceDiscovery(pairing);
            } catch (Exception error) {
                owner.controlLog.write("pairing discovery stop failed " + error);
            }
        }
        NsdManager.DiscoveryListener connect = owner.connectListener;
        owner.connectListener = null;
        if (connect != null) {
            try {
                owner.nsdManager.stopServiceDiscovery(connect);
            } catch (Exception error) {
                owner.controlLog.write("connect discovery stop failed " + error);
            }
        }
    }

    void startDiscovery() {
        if (!owner.available() || owner.nsdManager == null || owner.disabled) return;
        if (owner.pairingListener == null) {
            owner.pairingListener = new DiscoveryListener(AdbController.PAIRING_SERVICE, true);
            try {
                owner.nsdManager.discoverServices(AdbController.PAIRING_SERVICE, NsdManager.PROTOCOL_DNS_SD, owner.pairingListener);
            } catch (Exception error) {
                Log.w(AdbController.TAG, "pairing discovery failed", error);
                owner.pairingListener = null;
                owner.controlLog.write("pairing discovery failed " + error);
            }
        }
        if (owner.connectListener == null) {
            owner.connectListener = new DiscoveryListener(AdbController.CONNECT_SERVICE, false);
            try {
                owner.nsdManager.discoverServices(AdbController.CONNECT_SERVICE, NsdManager.PROTOCOL_DNS_SD, owner.connectListener);
            } catch (Exception error) {
                Log.w(AdbController.TAG, "connect discovery failed", error);
                owner.connectListener = null;
                owner.controlLog.write("connect discovery failed " + error);
            }
        }
    }

    /**
     * 只接受本机地址的 mDNS 服务。
     *
     * <p>本机地址枚举为空/抛错（自检能力不可用）时才走兜底；枚举到了本机地址、
     * 只是没等到自己的服务，就拒绝别的设备，保持等待。
     */
    boolean isSelfService(NsdServiceInfo info) {
        InetAddress address = info.getHost();
        if (address == null) return false;
        String host = AdbAddressFilter.normalize(address.getHostAddress());
        Set<String> locals = localAddresses();
        if (!locals.isEmpty()) {
            boolean self = AdbAddressFilter.isSelf(host, locals);
            if (!self) owner.controlLog.write("reject service " + info.getServiceName() + " " + host);
            return self;
        }
        // 自检能力不可用：优先按序列号匹配服务名，再退回旧行为。
        try {
            String serial = Build.SERIAL;
            if (serial != null && !serial.isEmpty() && !"unknown".equals(serial)
                    && info.getServiceName().startsWith("adb-" + serial + "-")) {
                owner.controlLog.write("filter fallback serial " + info.getServiceName());
                return true;
            }
        } catch (Throwable ignored) {
        }
        owner.controlLog.write("filter fallback accept " + info.getServiceName() + " " + host);
        return true;
    }

    private Set<String> localAddresses() {
        long now = System.currentTimeMillis();
        if (now - owner.localCacheAt < 5000L) return owner.localCache;
        Set<String> values = new HashSet<>();
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            while (interfaces != null && interfaces.hasMoreElements()) {
                NetworkInterface networkInterface = interfaces.nextElement();
                if (!networkInterface.isUp()) continue;
                for (InterfaceAddress address : networkInterface.getInterfaceAddresses()) {
                    if (address.getAddress() != null) {
                        values.add(AdbAddressFilter.normalize(address.getAddress().getHostAddress()));
                    }
                }
            }
        } catch (Exception error) {
            owner.controlLog.write("local addresses failed " + error);
            values.clear();
        }
        owner.localCache = values;
        owner.localCacheAt = now;
        return values;
    }

    boolean tcpReachable(int port) {
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress("127.0.0.1", port), 300);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    /** 每条 mDNS 服务一个发现器；解析出来的 host/port 过滤成本机后进候选集合。 */
    final class DiscoveryListener implements NsdManager.DiscoveryListener {
        private final String serviceType;
        private final boolean pairing;

        DiscoveryListener(String serviceType, boolean pairing) {
            this.serviceType = serviceType;
            this.pairing = pairing;
        }

        @Override
        public void onDiscoveryStarted(String type) {
            owner.controlLog.write("discovery started " + type);
        }

        @Override
        public void onServiceFound(NsdServiceInfo info) {
            try {
                owner.nsdManager.resolveService(info, new NsdManager.ResolveListener() {
                    @Override
                    public void onResolveFailed(NsdServiceInfo failed, int errorCode) {
                        owner.controlLog.write("resolve failed " + failed.getServiceName() + " code=" + errorCode);
                    }

                    @Override
                    public void onServiceResolved(NsdServiceInfo resolved) {
                        // 被重启掉的旧发现器仍可能回调，别拿过期结果覆盖。
                        if (!pairing && owner.connectListener != DiscoveryListener.this) return;
                        if (pairing && owner.pairingListener != DiscoveryListener.this) return;
                        if (owner.disabled) return;
                        InetAddress address = resolved.getHost();
                        if (address == null) return;
                        String host = address.getHostAddress();
                        int port = resolved.getPort();
                        if (!isSelfService(resolved)) return;
                        long now = System.currentTimeMillis();
                        if (pairing) {
                            owner.pairingCandidates.add(port, now);
                            if (!owner.connected) {
                                owner.setState(AdbController.STATE_WAITING_PAIR, "pairing service " + port);
                                owner.lastError = "";
                            }
                            owner.controlLog.write("resolved pairing " + host + ":" + port);
                        } else {
                            owner.connectCandidates.add(port, now);
                            owner.controlLog.write("resolved connect " + host + ":" + port);
                            if (!owner.connected) {
                                owner.candidateGeneration.incrementAndGet();
                                if (AdbController.STATE_OFF.equals(AdbController.state)) {
                                    owner.setState(AdbController.STATE_SEARCHING, "connect service resolved");
                                }
                                owner.connector.requestConnect();
                            }
                        }
                    }
                });
            } catch (Exception error) {
                Log.w(AdbController.TAG, "resolve threw", error);
                owner.controlLog.write("resolve threw " + error);
            }
        }

        @Override
        public void onServiceLost(NsdServiceInfo info) {
            // 配对弹窗被切走时服务会消失，但端口可能还开着；保留候选到 TTL。
        }

        @Override
        public void onDiscoveryStopped(String type) {
        }

        @Override
        public void onStartDiscoveryFailed(String type, int errorCode) {
            owner.controlLog.write("start discovery failed " + type + " code=" + errorCode);
            if (pairing) owner.pairingListener = null;
            else if (owner.connectListener == this) owner.connectListener = null;
            owner.connector.wakeAfter(30_000);
        }

        @Override
        public void onStopDiscoveryFailed(String type, int errorCode) {
        }
    }
}
