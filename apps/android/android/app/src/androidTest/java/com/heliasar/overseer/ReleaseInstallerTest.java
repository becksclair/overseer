package com.heliasar.overseer;

import static org.junit.Assert.*;

import android.content.Context;
import androidx.core.content.FileProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.HexFormat;
import okhttp3.HttpUrl;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class ReleaseInstallerTest {
    // Desktop filesystems can permit operations Android denies even inside the app's own directory.
    @Test public void installerCanReadThePinnedApkThroughFileProvider() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File updates = ReleaseUpdates.directory(context);
        Files.createDirectories(updates.toPath());
        TemporaryFolder temp = new TemporaryFolder(updates);
        temp.create();
        try {
            File directory = temp.getRoot();
            HttpUrl root = HttpUrl.get("https://example.invalid/updates/");
            byte[] bytes = {1, 2, 3};
            String digest = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
            ReleaseApk release = new ReleaseApk(2, "2", root.resolve("app.apk"), digest);
            Files.write(release.file(directory).toPath(), bytes);
            release.publish(directory, (apk, version, name) -> {});

            File selected = ReleaseApk.forInstaller(directory, root, 1);
            var uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", selected);
            ReleaseApk.clean(directory, null, null);
            try (var input = context.getContentResolver().openInputStream(uri)) {
                assertArrayEquals(bytes, input.readAllBytes());
            }
            ReleaseApk.installerClosed(directory);
            ReleaseApk.clean(directory, null, null);
            assertFalse(selected.exists());
        } finally {
            temp.delete();
        }
    }
}
