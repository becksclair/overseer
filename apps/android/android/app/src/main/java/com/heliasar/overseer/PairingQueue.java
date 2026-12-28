package com.heliasar.overseer;

import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/** Credentials and the keystore belong to the process. Only replies belong to an activity. */
final class PairingQueue {
    private static final Executor IO = Executors.newSingleThreadExecutor();
    private final Map<Reply, PluginCall> calls = new HashMap<>();
    private boolean detached;

    // Work must capture only application context and data. A PluginCall owns the whole bridge.
    synchronized void execute(PluginCall call, Consumer<Reply> work) {
        if (detached) return;
        Reply reply = new Reply();
        calls.put(reply, call);
        IO.execute(() -> work.accept(reply));
    }

    synchronized boolean owns(Reply reply) {
        return calls.containsKey(reply);
    }

    synchronized void detach() {
        detached = true;
        calls.clear();
    }

    final class Reply {
        PluginCall take() {
            synchronized (PairingQueue.this) {
                return calls.remove(this);
            }
        }

        void resolve(JSObject result) {
            PluginCall call = take();
            if (call != null) call.resolve(result);
        }

        void reject(String message, String code) {
            PluginCall call = take();
            if (call != null) call.reject(message, code);
        }
    }
}
