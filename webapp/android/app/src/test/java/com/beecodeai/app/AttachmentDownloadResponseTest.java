package com.beecodeai.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.io.ByteArrayOutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import okhttp3.mockwebserver.SocketPolicy;
import okio.Buffer;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

public class AttachmentDownloadResponseTest {
    private MockWebServer server;

    @Before
    public void startServer() throws Exception {
        server = new MockWebServer();
        server.start();
    }

    @After
    public void stopServer() throws Exception {
        server.shutdown();
    }

    @Test
    public void acceptsCanonicalHeadersAndExactPostBytes() throws Exception {
        byte[] bytes = new byte[]{0, 1, (byte) 255, 2};
        server.enqueue(response("bytes.bin", "application/octet-stream", bytes.length, bytes));
        String body = "{\"taskId\":\"task-1\",\"attachmentRef\":\"attachment://ref.bin\"}";
        HttpURLConnection connection = post(body);

        ByteArrayOutputStream output = new ByteArrayOutputStream();
        try (AttachmentDownloadResponse response = AttachmentDownloadResponse.open(connection)) {
            assertEquals("bytes.bin", response.filename());
            assertEquals("application/octet-stream", response.mediaType());
            assertEquals(bytes.length, response.sizeBytes());
            response.copyTo(output);
        }

        RecordedRequest request = server.takeRequest();
        assertEquals("POST", request.getMethod());
        assertEquals("/api/attachment/download", request.getPath());
        assertEquals(body, request.getBody().readUtf8());
        assertArrayEquals(bytes, output.toByteArray());
    }

    @Test
    public void acceptsAnEmptyFile() throws Exception {
        server.enqueue(response("empty.bin", "application/octet-stream", 0, new byte[0]));
        try (AttachmentDownloadResponse response = AttachmentDownloadResponse.open(post("{}"))) {
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            response.copyTo(output);
            assertEquals(0, output.size());
        }
    }

    @Test
    public void rejectsInvalidContentTypeAndLengthHeaders() throws Exception {
        server.enqueue(response("valid.bin", "application/octet-stream", 1, new byte[]{1})
                .setHeader("Content-Type", "text/plain"));
        assertThrows(Exception.class, () -> AttachmentDownloadResponse.open(post("{}")));

        server.enqueue(response("valid.bin", "application/octet-stream", 1, new byte[]{1})
                .setHeader("Content-Length", "+1"));
        assertThrows(Exception.class, () -> AttachmentDownloadResponse.open(post("{}")));

        server.enqueue(response("valid.bin", "application/octet-stream", 1, new byte[]{1})
                .removeHeader("X-Attachment-Filename"));
        assertThrows(Exception.class, () -> AttachmentDownloadResponse.open(post("{}")));
    }

    @Test
    public void rejectsMalformedMetadataOversizeAndShortBody() throws Exception {
        assertRejected("bad name.bin", "application/octet-stream", 1, new byte[]{1});
        assertRejected("valid.bin", "not-a-mime", 1, new byte[]{1});
        assertRejected("valid.bin", "application/octet-stream", 100L * 1024L * 1024L + 1, new byte[0]);
        assertRejected("valid.bin", "application/octet-stream", 2, new byte[]{1});
    }

    private void assertRejected(String filename, String mediaType, long length, byte[] bytes) {
        server.enqueue(response(filename, mediaType, length, bytes));
        assertThrows(Exception.class, () -> {
            HttpURLConnection connection = post("{}");
            try (AttachmentDownloadResponse response = AttachmentDownloadResponse.open(connection)) {
                response.copyTo(new ByteArrayOutputStream());
            }
        });
    }

    private HttpURLConnection post(String body) throws Exception {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        URL url = server.url("/api/attachment/download").url();
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setRequestMethod("POST");
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "application/json");
        connection.setFixedLengthStreamingMode(bytes.length);
        connection.getOutputStream().write(bytes);
        connection.getOutputStream().close();
        return connection;
    }

    private static MockResponse response(
            String filename,
            String mediaType,
            long length,
            byte[] bytes
    ) {
        MockResponse response = new MockResponse()
                .setBody(new Buffer().write(bytes))
                .setHeader("Content-Type", "application/octet-stream")
                .setHeader("Content-Length", Long.toString(length))
                .setHeader("X-Attachment-Filename", filename)
                .setHeader("X-Attachment-Media-Type", mediaType);
        if (length == 2 && bytes.length == 1) {
            response.setBody(new Buffer().write(new byte[]{1, 2}));
            response.setHeader("Content-Length", "2");
            response.setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY);
        }
        return response;
    }
}
