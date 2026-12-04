package com.beecodeai.vision;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/** H.264 的 Annex-B / AVCC 拆分与拼接。 */
public final class Nal {
    private Nal() {
    }

    public static List<byte[]> split(byte[] data) {
        List<byte[]> units = new ArrayList<>();
        int start = -1;
        int index = 0;
        while (index + 2 < data.length) {
            if (data[index] == 0 && data[index + 1] == 0 && data[index + 2] == 1) {
                if (start >= 0) add(units, data, start, index);
                index += 3;
                start = index;
            } else {
                index++;
            }
        }
        if (start >= 0) {
            add(units, data, start, data.length);
            return units;
        }
        int position = 0;
        while (position + 4 <= data.length) {
            int length = ((data[position] & 0xff) << 24) | ((data[position + 1] & 0xff) << 16)
                    | ((data[position + 2] & 0xff) << 8) | (data[position + 3] & 0xff);
            if (length <= 0 || position + 4 + length > data.length) break;
            units.add(Arrays.copyOfRange(data, position + 4, position + 4 + length));
            position += 4 + length;
        }
        return units;
    }

    private static void add(List<byte[]> units, byte[] data, int from, int to) {
        while (to > from && data[to - 1] == 0) to--;
        if (to > from) units.add(Arrays.copyOfRange(data, from, to));
    }

    public static byte[] concat(byte[]... parts) {
        int size = 0;
        for (byte[] part : parts) size += part.length;
        byte[] out = new byte[size];
        int offset = 0;
        for (byte[] part : parts) {
            System.arraycopy(part, 0, out, offset, part.length);
            offset += part.length;
        }
        return out;
    }
}
