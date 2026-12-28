package com.heliasar.overseer;

import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import java.util.function.Supplier;

/** Credentials and the keystore belong to the process. Only replies belong to an activity. */
final class PairingQueue {
    private static final Executor IO = Executors.newSingleThreadExecutor();
    private static final AtomicInteger PENDING = new AtomicInteger();

    // Only the serial worker reads or writes this. Never retain a call, exception or pairing code.
    private record Completion(String error, String code) {}
    private static Completion missed;

    private final Map<Reply, PluginCall> calls = new HashMap<>();
    private boolean detached;

    // Work must capture only application context and data. A PluginCall owns the whole bridge.
    synchronized void execute(PluginCall call, Consumer<Reply> work) {
        if (detached) return;
        Reply reply = new Reply();
        calls.put(reply, call);
        PENDING.incrementAndGet();
        IO.execute(() -> {
            try {
                work.accept(reply);
            } finally {
                PENDING.decrementAndGet();
            }
        });
    }

    void status(PluginCall call, Supplier<JSObject> read) {
        // The credential can already be stored while the computer is still deciding.
        // Never let a recreated screen compose messages or pair against that intermediate state.
        if (PENDING.get() != 0 && !call.getBoolean("wait", false)) {
            call.resolve(new JSObject().put("pending", true));
            return;
        }
        execute(call, reply -> {
            if (!owns(reply)) return;
            JSObject result = read.get();
            PluginCall target = reply.take();
            if (target == null) return;
            if (missed != null) {
                if (missed.error() == null) result.put("pairingChanged", true);
                else {
                    result.put("pairingError", missed.error());
                    result.put("pairingErrorCode", missed.code());
                }
                missed = null;
            }
            target.resolve(result);
        });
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
            missed = call == null ? new Completion(null, null) : null;
            if (call != null) call.resolve(result);
        }

        void reject(String message, String code) {
            PluginCall call = take();
            missed = call == null ? new Completion(message, code) : null;
            if (call != null) call.reject(message, code);
        }
    }
}
