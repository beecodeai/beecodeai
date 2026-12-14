package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import com.beecodeai.vision.StreamServer;

import org.junit.Test;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

public class ScreenServiceClientTest {
    @Test
    public void framePreservesServiceError() throws Exception {
        assertFrameError("{\"code\":\"ScreenNoFrame\",\"message\":\"尚未收到虚拟屏画面\"}",
                "ScreenNoFrame", "尚未收到虚拟屏画面");
        assertFrameError("{\"code\":\"OtherError\",\"message\":\"other\"}", "OtherError", "other");
        assertFrameError("", "ScreenStartFailed", "取帧失败：503");
    }

    @Test
    public void connectionFailureIsNotAnEmptyScreen() throws Exception {
        int port;
        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            port = server.getLocalPort();
        }
        ScreenController.ScreenException error = assertThrows(ScreenController.ScreenException.class,
                () -> new ScreenServiceClient(null).getBytes(port, "/api/screen/frame"));
        assertEquals("ScreenStartFailed", error.code);
    }

    private void assertFrameError(String body, String code, String message) throws Exception {
        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(5000);
            FutureTask<ScreenController.ScreenException> request = new FutureTask<>(() ->
                    assertThrows(ScreenController.ScreenException.class, () ->
                            new ScreenServiceClient(null).getBytes(server.getLocalPort(), "/api/screen/frame")));
            new Thread(request).start();
            try (Socket socket = server.accept()) {
                socket.setSoTimeout(5000);
                BufferedReader in = new BufferedReader(new InputStreamReader(socket.getInputStream()));
                while (!in.readLine().isEmpty()) { /* Consume request headers. */ }
                StreamServer.respondJson(socket, "503 Service Unavailable", body);
            }
            ScreenController.ScreenException error = request.get(5, TimeUnit.SECONDS);
            assertEquals(code, error.code);
            assertEquals(message, error.getMessage());
        }
    }
}
