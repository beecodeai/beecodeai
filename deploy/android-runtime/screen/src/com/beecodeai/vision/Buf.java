package com.beecodeai.vision;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;

/** 大端字节缓冲：拼 MP4 box 用。 */
public final class Buf {
    private final ByteArrayOutputStream out = new ByteArrayOutputStream();

    public Buf u8(int value) { out.write(value & 0xff); return this; }
    public Buf u16(int value) { u8(value >>> 8); u8(value); return this; }
    public Buf u24(int value) { u8(value >>> 16); u8(value >>> 8); u8(value); return this; }
    public Buf u32(long value) {
        u8((int) ((value >>> 24) & 0xff));
        u8((int) ((value >>> 16) & 0xff));
        u8((int) ((value >>> 8) & 0xff));
        u8((int) (value & 0xff));
        return this;
    }
    public Buf u64(long value) { u32((value >>> 32) & 0xffffffffL).u32(value & 0xffffffffL); return this; }
    public Buf fourcc(String text) { return raw(text.getBytes(StandardCharsets.ISO_8859_1)); }
    public Buf raw(byte[] data) { out.write(data, 0, data.length); return this; }
    public Buf zeros(int count) { for (int index = 0; index < count; index++) out.write(0); return this; }

    public Buf matrix() {
        return u32(0x00010000).u32(0).u32(0)
                .u32(0).u32(0x00010000).u32(0)
                .u32(0).u32(0).u32(0x40000000);
    }

    public byte[] bytes() { return out.toByteArray(); }

    /** 包成普通 box。 */
    public byte[] box(String type) {
        byte[] payload = out.toByteArray();
        return new Buf().u32(payload.length + 8).fourcc(type).raw(payload).bytes();
    }

    /** 包成 full box（version + flags）。 */
    public byte[] fullBox(String type, int version, int flags) {
        byte[] payload = out.toByteArray();
        return new Buf().u32(payload.length + 12).fourcc(type)
                .u8(version).u24(flags).raw(payload).bytes();
    }
}
