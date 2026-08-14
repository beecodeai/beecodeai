package com.beecodeai.app;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.util.regex.Pattern;

final class AttachmentDownloadResponse implements AutoCloseable {
    static final long MAX_BYTES = 100L * 1024L * 1024L;
    private static final Pattern FILENAME = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$");
    private static final Pattern MEDIA_TYPE = Pattern.compile("^[-+.A-Za-z0-9]+/[-+.A-Za-z0-9]+$");
    private static final Pattern LENGTH = Pattern.compile("^(?:0|[1-9][0-9]*)$");

    private final String filename;
    private final String mediaType;
    private final long sizeBytes;
    private final InputStream input;

    private AttachmentDownloadResponse(
            String filename,
            String mediaType,
            long sizeBytes,
            InputStream input
    ) {
        this.filename = filename;
        this.mediaType = mediaType;
        this.sizeBytes = sizeBytes;
        this.input = input;
    }

    static AttachmentDownloadResponse open(HttpURLConnection connection) throws Exception {
        int status = connection.getResponseCode();
        if (status < 200 || status >= 300) {
            throw new IllegalStateException("Server rejected attachment download: " + status);
        }
        String contentType = connection.getHeaderField("Content-Type");
        String rawLength = connection.getHeaderField("Content-Length");
        String filename = connection.getHeaderField("X-Attachment-Filename");
        String mediaType = connection.getHeaderField("X-Attachment-Media-Type");
        if (contentType == null || !"application/octet-stream".equalsIgnoreCase(contentType)
                || rawLength == null || !LENGTH.matcher(rawLength).matches()
                || filename == null || !FILENAME.matcher(filename).matches()
                || mediaType == null || !MEDIA_TYPE.matcher(mediaType).matches()) {
            throw new IllegalStateException("Invalid attachment response headers");
        }
        long sizeBytes;
        try {
            sizeBytes = Long.parseLong(rawLength);
        } catch (NumberFormatException error) {
            throw new IllegalStateException("Invalid attachment response length", error);
        }
        if (sizeBytes > MAX_BYTES) {
            throw new IllegalStateException("Invalid attachment response length");
        }
        return new AttachmentDownloadResponse(
                filename,
                mediaType,
                sizeBytes,
                connection.getInputStream()
        );
    }

    String filename() {
        return filename;
    }

    String mediaType() {
        return mediaType;
    }

    long sizeBytes() {
        return sizeBytes;
    }

    void copyTo(OutputStream output) throws Exception {
        byte[] buffer = new byte[64 * 1024];
        long received = 0;
        while (true) {
            int count = input.read(buffer);
            if (count == -1) break;
            received += count;
            if (received > sizeBytes || received > MAX_BYTES) {
                throw new IllegalStateException("Attachment response length mismatch");
            }
            output.write(buffer, 0, count);
        }
        if (received != sizeBytes) {
            throw new IllegalStateException("Attachment response length mismatch");
        }
        output.flush();
    }

    @Override
    public void close() throws IOException {
        input.close();
    }
}
