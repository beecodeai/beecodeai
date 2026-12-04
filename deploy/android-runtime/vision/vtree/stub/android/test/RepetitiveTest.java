package android.test;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

/** uiautomator 旧测试运行器会反射这个注解；Android 15 上 android.test.runner 不在 classpath，补一个同名声明。 */
@Retention(RetentionPolicy.RUNTIME)
@Target(ElementType.METHOD)
public @interface RepetitiveTest {
    int numIterations() default 1;
}
