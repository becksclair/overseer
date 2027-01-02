package com.heliasar.overseer;

import static org.junit.Assert.assertNotEquals;

import java.io.InputStream;
import org.junit.Test;

public class PhoneCommandsTest {
    /** What the app names its first answer after Android started it again, with nothing left in memory. */
    private static Object firstName() throws Exception {
        Class<?> here = PhoneCommands.Answer.class;
        var process = new ClassLoader(here.getClassLoader()) {
            @Override protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
                if (!name.startsWith(PhoneCommands.class.getName())) return super.loadClass(name, resolve);
                Class<?> known = findLoadedClass(name);
                if (known != null) return known;
                try (InputStream code = getResourceAsStream(name.replace('.', '/') + ".class")) {
                    byte[] bytes = code.readAllBytes();
                    return defineClass(name, bytes, 0, bytes.length);
                } catch (java.io.IOException missing) {
                    throw new ClassNotFoundException(name, missing);
                }
            }
        };
        var name = process.loadClass(here.getName()).getDeclaredMethod("name", String.class);
        name.setAccessible(true);
        return name.invoke(null, "app");
    }

    @Test
    public void anAnswerToAnEarlierProcessBelongsToNoLaterCommand() throws Exception {
        assertNotEquals(firstName(), firstName());
    }
}
