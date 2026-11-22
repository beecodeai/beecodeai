package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

/**
 * 服务端错误码 → 用户文案。
 *
 * 这些是接入失败时用户唯一能看到的原因：码对了才不会一直提示「检查网络」。
 * 只测纯函数；HTTP 与配置码解码在真机验收里验。
 */
public class DaemonConnectionTest {
    @Test
    public void mapsConfigCodeErrors() {
        assertEquals("配置码无效，请让管理员重新生成。",
                DaemonConnection.messageFor("EnrollmentCodeInvalid", 401));
        assertEquals("配置码已过期，请让管理员重新生成。",
                DaemonConnection.messageFor("EnrollmentCodeExpired", 410));
        assertEquals("这台电脑已在服务器上删除，请重新添加后接入。",
                DaemonConnection.messageFor("ComputerDeleted", 200));
        assertEquals("只读账号名下不能添加电脑。",
                DaemonConnection.messageFor("ReadOnlyAccount", 403));
    }

    @Test
    public void fallsBackToStatusCode() {
        assertEquals("接入没有成功（HTTP 500）。查看运行日志。",
                DaemonConnection.messageFor("", 500));
        assertEquals("接入没有成功（HTTP 502）。查看运行日志。",
                DaemonConnection.messageFor("UnknownCode", 502));
    }
}
