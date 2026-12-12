package com.beecodeai.app.server;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.util.concurrent.Callable;

/** callbacks.handler 的入队语义与 callbacks.create 的构造器预校验。 */
public class ScriptCallbackBridgeTypesTest {
    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    private ScriptCallbackBridge bridge;

    @Before
    public void setUp() throws Exception {
        File dexCache = folder.newFolder("script-dex");
        bridge = new ScriptCallbackBridge(dexCache);
    }

    static class PublicNoArg {
        public PublicNoArg() {}
    }

    static class ProtectedNoArg {
        protected ProtectedNoArg() {}
    }

    static class PackageNoArg {
        PackageNoArg() {}
    }

    static class NoNoArg {
        public NoNoArg(int value) {}
    }

    @Test
    public void handlerEnqueuesTagMethodAndArgs() throws Throwable {
        InvocationHandler handler = bridge.handler("scan");
        Method run = Runnable.class.getMethod("run");
        handler.invoke(this, run, null);

        CallbackEvent event = bridge.poll(0);
        assertEquals("scan", event.tag);
        assertEquals("run", event.method);
        assertNull(event.args);
        assertEquals(0, bridge.size());
    }

    @Test
    public void handlerDefaultsTagToCallback() throws Throwable {
        InvocationHandler handler = bridge.handler("");
        handler.invoke(this, Runnable.class.getMethod("run"), null);

        assertEquals("callback", bridge.poll(0).tag);
    }

    @Test
    public void handlerObjectMethodsDoNotEnqueue() throws Throwable {
        InvocationHandler handler = bridge.handler("scan");

        assertEquals("proxy:scan", handler.invoke(this, Object.class.getMethod("toString"), null));
        assertEquals(System.identityHashCode(this),
                handler.invoke(this, Object.class.getMethod("hashCode"), null));
        assertTrue((Boolean) handler.invoke(this, Object.class.getMethod("equals", Object.class),
                new Object[]{this}));
        assertFalse((Boolean) handler.invoke(this, Object.class.getMethod("equals", Object.class),
                new Object[]{"other"}));
        assertEquals(0, bridge.size());
    }

    @Test
    public void handlerReturnsDefaultValues() throws Throwable {
        InvocationHandler handler = bridge.handler("scan");

        assertEquals(Integer.valueOf(0),
                handler.invoke(this, Integer.class.getMethod("intValue"), null));
        assertEquals(Boolean.FALSE,
                handler.invoke(this, Boolean.class.getMethod("booleanValue"), null));
        assertNull(handler.invoke(this, Callable.class.getMethod("call"), null));
    }

    @Test
    public void publicNoArgPasses() {
        ScriptCallbackBridge.requireNoArgConstructor(PublicNoArg.class);
    }

    @Test
    public void protectedNoArgPasses() {
        ScriptCallbackBridge.requireNoArgConstructor(ProtectedNoArg.class);
    }

    @Test
    public void missingNoArgFails() {
        IllegalArgumentException error = assertThrows(IllegalArgumentException.class,
                () -> ScriptCallbackBridge.requireNoArgConstructor(NoNoArg.class));
        assertTrue(error.getMessage(), error.getMessage().contains("没有无参构造"));
        assertTrue(error.getCause() instanceof NoSuchMethodException);
    }

    @Test
    public void inaccessibleNoArgFails() {
        IllegalArgumentException error = assertThrows(IllegalArgumentException.class,
                () -> ScriptCallbackBridge.requireNoArgConstructor(PackageNoArg.class));
        assertTrue(error.getMessage(), error.getMessage().contains("生成的子类无法调用"));
    }
}
