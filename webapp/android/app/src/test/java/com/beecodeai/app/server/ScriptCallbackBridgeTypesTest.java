package com.beecodeai.app.server;

import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** callbacks.create 的构造器预校验：不通过就不该走到 ProxyBuilder.build()。 */
public class ScriptCallbackBridgeTypesTest {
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
