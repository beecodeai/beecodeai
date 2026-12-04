package com.beecodeai.vision;

import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.List;

/**
 * 极简 fMP4 封装：init 只发一次，之后每个关键帧起一个 moof+mdat 分片。
 *
 * <p>虚拟屏幕服务和隐藏浏览器共用同一份实现（同一份代码，两处用）。
 */
public final class Fmp4Muxer {
    private static final String TAG = "Fmp4Muxer";
    private static final int TIMESCALE = 90_000;
    private static final int FPS = 30;
    /**
     * 推流帧率上限。编码器会按屏幕刷新出片（这块屏实测 100+ fps），全推给查看器时
     * WebView 的 MSE 解码跟不上，播放端只剩 3～4 fps。按 30 fps 抽帧后解码负载降到 1/4，
     * 时间戳仍用真实 PTS，播放速度不受影响。
     */
    private static final long MIN_SAMPLE_GAP_US = 1_000_000L / FPS;
    private long lastPublishedUs = -1;
    private boolean started = false;
    private long lastLogAt = 0;
    private int publishedSamples = 0;
    private int fragmentsInWindow = 0;
    private long publishedBytes = 0;

    private final int width;
    private final int height;
    private final StreamServer stream;
    private final List<byte[]> samples = new ArrayList<>();
    private final List<Integer> durations = new ArrayList<>();
    private final List<Boolean> keyframes = new ArrayList<>();
    private byte[] sps;
    private byte[] pps;
    private byte[] init;
    private long decodeTime;
    private long lastPtsUs = -1;
    private long sequence;

    public Fmp4Muxer(int width, int height, StreamServer stream) {
        this.width = width;
        this.height = height;
        this.stream = stream;
    }

    public void setCodecConfig(byte[] config) {
        for (byte[] unit : Nal.split(config)) {
            int type = unit[0] & 0x1f;
            if (type == 7) sps = unit;
            if (type == 8) pps = unit;
        }
        ensureInit();
    }

    public synchronized void addSample(byte[] data, long ptsUs, boolean key) {
        ByteArrayOutputStream avcc = new ByteArrayOutputStream(data.length + 32);
        for (byte[] unit : Nal.split(data)) {
            if (unit.length == 0) continue;
            int type = unit[0] & 0x1f;
            if (type == 7) sps = unit;
            else if (type == 8) pps = unit;
            avcc.write((unit.length >>> 24) & 0xff);
            avcc.write((unit.length >>> 16) & 0xff);
            avcc.write((unit.length >>> 8) & 0xff);
            avcc.write(unit.length & 0xff);
            avcc.write(unit, 0, unit.length);
        }
        ensureInit();
        if (init == null) return;
        // 第一帧必须是关键帧，之后每帧都要（不能因为刚发过关键帧、缓冲区空了就把后续帧丢掉：
        // 那样每片只剩一帧，播放器一秒只有四五帧）。
        if (!started) {
            if (!key) return;
            started = true;
        }
        // 按 30 fps 抽帧：关键帧必留（它决定分片起点），其余帧离上一帧太近就丢掉。
        if (!key && lastPublishedUs >= 0 && ptsUs - lastPublishedUs < MIN_SAMPLE_GAP_US) return;
        if (key && !samples.isEmpty()) flushFragment();
        int duration = TIMESCALE / FPS;
        if (lastPtsUs >= 0 && ptsUs > lastPtsUs) {
            duration = (int) Math.max(1, Math.min(TIMESCALE, (ptsUs - lastPtsUs) * TIMESCALE / 1_000_000L));
        }
        lastPtsUs = ptsUs;
        lastPublishedUs = ptsUs;
        samples.add(avcc.toByteArray());
        durations.add(duration);
        keyframes.add(key);
        // 关键帧立即出片：静止画面可能只有这一帧，等到攒满就没有查看器能看到的画面了。
        if (key) flushFragment();
        else if (samples.size() >= FPS * 2) flushFragment();
    }

    private void flushFragment() {
        if (samples.isEmpty()) return;
        int count = samples.size();
        byte[] draft = buildMoof(count, decodeTime, 0);
        byte[] moof = buildMoof(count, decodeTime, draft.length + 8);
        Buf mdat = new Buf();
        for (byte[] sample : samples) mdat.raw(sample);
        byte[] mdatBox = mdat.box("mdat");
        byte[] fragment = Nal.concat(moof, mdatBox);
        for (int index = 0; index < count; index++) decodeTime += durations.get(index);
        sequence++;
        publishedSamples += count;
        long now = android.os.SystemClock.elapsedRealtime();
        if (lastLogAt == 0) lastLogAt = now;
        if (now - lastLogAt >= 1000) {
            System.out.println("SCREEN_PUBLISH_FPS=" + publishedSamples
                    + " samples/s, fragments=" + fragmentsInWindow + ", bytes=" + publishedBytes);
            System.out.flush();
            publishedSamples = 0;
            fragmentsInWindow = 0;
            publishedBytes = 0;
            lastLogAt = now;
        }
        fragmentsInWindow++;
        publishedBytes += fragment.length;
        stream.publishFragment(fragment);
        samples.clear();
        durations.clear();
        keyframes.clear();
    }

    private byte[] buildMoof(int count, long baseTime, int dataOffset) {
        byte[] mfhd = new Buf().u32(sequence + 1).fullBox("mfhd", 0, 0);
        byte[] tfhd = new Buf().u32(1).u32(FPS).u32(0x01010000)
                .fullBox("tfhd", 0, 0x020000 | 0x000008 | 0x000020);
        byte[] tfdt = new Buf().u64(baseTime).fullBox("tfdt", 1, 0);
        Buf trun = new Buf().u32(count).u32(dataOffset);
        for (int index = 0; index < count; index++) {
            trun.u32(durations.get(index));
            trun.u32(samples.get(index).length);
            trun.u32(keyframes.get(index) ? 0x02000000 : 0x01010000);
        }
        byte[] trunBox = trun.fullBox("trun", 0, 0x000001 | 0x000100 | 0x000200 | 0x000400);
        byte[] traf = new Buf().raw(tfhd).raw(tfdt).raw(trunBox).box("traf");
        return new Buf().raw(mfhd).raw(traf).box("moof");
    }

    private void ensureInit() {
        if (init != null || sps == null || pps == null || sps.length < 4) return;
        byte[] avcC = new Buf().u8(1).u8(sps[1] & 0xff).u8(sps[2] & 0xff).u8(sps[3] & 0xff)
                .u8(0xff).u8(0xe1).u16(sps.length).raw(sps)
                .u8(1).u16(pps.length).raw(pps).box("avcC");
        byte[] avc1 = new Buf()
                .zeros(6).u16(1)
                .u16(0).u16(0).zeros(12)
                .u16(width).u16(height)
                .u32(0x00480000).u32(0x00480000).u32(0)
                .u16(1).zeros(32).u16(0x0018).u16(0xffff)
                .raw(avcC).box("avc1");
        byte[] stsd = new Buf().u32(1).raw(avc1).fullBox("stsd", 0, 0);
        byte[] stts = new Buf().u32(0).fullBox("stts", 0, 0);
        byte[] stsc = new Buf().u32(0).fullBox("stsc", 0, 0);
        byte[] stsz = new Buf().u32(0).u32(0).fullBox("stsz", 0, 0);
        byte[] stco = new Buf().u32(0).fullBox("stco", 0, 0);
        byte[] stbl = new Buf().raw(stsd).raw(stts).raw(stsc).raw(stsz).raw(stco).box("stbl");
        byte[] vmhd = new Buf().u16(0).zeros(6).fullBox("vmhd", 0, 1);
        byte[] url = new Buf().fullBox("url ", 0, 1);
        byte[] dref = new Buf().u32(1).raw(url).fullBox("dref", 0, 0);
        byte[] dinf = new Buf().raw(dref).box("dinf");
        byte[] minf = new Buf().raw(vmhd).raw(dinf).raw(stbl).box("minf");
        byte[] mdhd = new Buf().u32(0).u32(0).u32(TIMESCALE).u32(0).u16(0x55c4).u16(0)
                .fullBox("mdhd", 0, 0);
        byte[] hdlr = new Buf().u32(0).fourcc("vide").zeros(12)
                .raw("VideoHandler\0".getBytes(java.nio.charset.StandardCharsets.UTF_8)).fullBox("hdlr", 0, 0);
        byte[] mdia = new Buf().raw(mdhd).raw(hdlr).raw(minf).box("mdia");
        byte[] tkhd = new Buf().u32(0).u32(0).u32(1).u32(0).u32(0).zeros(8)
                .u16(0).u16(0).u16(0).u16(0).matrix()
                .u32((long) width << 16).u32((long) height << 16)
                .fullBox("tkhd", 0, 3);
        byte[] trak = new Buf().raw(tkhd).raw(mdia).box("trak");
        byte[] mvhd = new Buf().u32(0).u32(0).u32(1000).u32(0)
                .u32(0x00010000).u16(0x0100).u16(0).zeros(8)
                .matrix().zeros(24).u32(2).fullBox("mvhd", 0, 0);
        byte[] trex = new Buf().u32(1).u32(1).u32(0).u32(0).u32(0).fullBox("trex", 0, 0);
        byte[] mvex = new Buf().raw(trex).box("mvex");
        byte[] moov = new Buf().raw(mvhd).raw(trak).raw(mvex).box("moov");
        byte[] ftyp = new Buf().fourcc("iso5").u32(0x200)
                .fourcc("iso5").fourcc("iso6").fourcc("mp41").fourcc("avc1").box("ftyp");
        init = Nal.concat(ftyp, moov);
        Log.i(TAG, "init bytes=" + init.length + " sps=" + sps.length + " pps=" + pps.length);
        stream.publishInit(init);
    }
}
